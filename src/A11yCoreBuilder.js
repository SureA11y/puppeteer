'use strict';

const core = require('@surea11y/core');

const { runa11yCoreInPage, internalsHookScript } = core;
const bindingBase = require('@surea11y/binding-base');
const {
  A11yCoreBuilderBase,
  createInPageScan,
  rethrowEngineError,
  queryOccurrenceElement,
  // How .frames(true) reads each frame (binding-base 1.7 and later).
  readFrameElement,
  isFrameDocumentEmpty,
  frameReadingOptions
} = bindingBase;
const frameEngineOptions = bindingBase.frameEngineOptions || ((engineOptions) => engineOptions);
// What a frame is under, with what the frames around it are under
// (binding-base 1.7 and later; aria-hidden and inert alike).
const inheritFrameReading = bindingBase.inheritFrameReading || ((above, reading) => ({
  ariaHidden: !!((above && above.ariaHidden) || (reading && reading.ariaHidden)),
  inert: !!((above && above.inert) || (reading && reading.inert))
}));

// The engine sent once per document and kept there between scans
// (binding-base 1.9 and later); with every scan otherwise.
const engineDelivery =
  typeof bindingBase.createEngineDelivery === 'function'
    ? bindingBase.createEngineDelivery(runa11yCoreInPage, { inPageEngine: loadInPageEngine() })
    : null;

// Core's build of the engine for drivers (core 1.19 and later): minified,
// ASCII only, other locales on demand. null with an older core.
function loadInPageEngine() {
  try {
    return require('@surea11y/core/in-page-engine').inPageEngine;
  } catch (e) {
    return null;
  }
}

// core's scan wrapped by createInPageScan(), so an engine error keeps its
// `code` across page.evaluate(); built on first use, as it takes the 5.6 MB
// engine source through new Function().
let inPageScan = null;

// One scan in a page or frame. The engine travels in the function's source:
// Puppeteer sends that as fast as an argument, and the page needs no eval.
function scanIn(frameOrPage, pageUrl, contextSelector, engineOptions, runOnly, holdStyleSheets) {
  if (engineDelivery) {
    return bindingBase.scanWithCachedEngine(
      (fn, arg) => frameOrPage.evaluate(fn, arg),
      engineDelivery,
      { pageUrl, contextSelector, engineOptions, runOnly },
      { holdStyleSheets }
    );
  }
  if (!inPageScan) inPageScan = createInPageScan(runa11yCoreInPage);
  return frameOrPage.evaluate(inPageScan, pageUrl, contextSelector, engineOptions, runOnly);
}

// How many sub-frames a .frames(true) scan runs at once.
const FRAME_CONCURRENCY = 4;

/** Maps `items` through async `fn`, at most `limit` at a time, keeping their order. */
async function mapInBatches(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next;
      next += 1;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/**
 * Puppeteer binding for surea11y -- scans a real, already-rendered page.
 *
 * const results = await new A11yCoreBuilder({ page })
 *   .include('#main')
 *   .exclude('.cookie-banner')
 *   .withTags(['wcag2a', 'wcag2aa'])
 *   .disableRules(['meta-refresh-no-exceptions'])
 *   .options({ contrast: { mode: 'auditorAssist' } })
 *   .analyze();
 *
 * `results` is @surea11y/core's own native result shape (checksResults /
 * rulesResults -- see ../core/docs/OUTPUT_SCHEMA.md), not the
 * violations/passes/incomplete/inapplicable shape used by other tools in
 * this space. Method names are modeled on common conventions in this space
 * for migration ease, but the richer native schema (severity, confidence,
 * occurrences, policy contract, WCAG SC mappings) is kept as-is rather than
 * reshaped to match.
 *
 * Extends `A11yCoreBuilderBase` (from `@surea11y/binding-base`), which owns
 * every method with no driver-specific work at all -- `include()`/
 * `exclude()`/`withTags()`/`disableTags()`/`withRules()`/`disableRules()`/
 * `options()`/`reportOnly()`/`elementRef()`/`frames()`/`withCustomRules()`'s
 * validation (including the default customRules stringification, correct
 * here since Puppeteer's `page.evaluate()` crosses a real serialization
 * boundary), and `_buildEngineArgs()`. This class adds exactly the parts
 * that are genuinely Puppeteer-specific: `analyze()`'s injection mechanics,
 * frame traversal, and `_attachElementRefs()`. See
 * `../binding-base/README.md` for what's shared and why.
 *
 * Opt in to scanning every frame on the page (including cross-origin
 * iframes) via .frames(true):
 *
 * const results = await new A11yCoreBuilder({ page }).frames(true).analyze();
 * // results.topFrame        -- same shape as the single-frame case above
 * // results.frames          -- array of the same native result shape, one per sub-frame
 *
 * Unlike script-injection-based accessibility engines (which need a
 * postMessage-based protocol to reach cross-origin
 * iframes, since they're injected as a plain <script> and are fully subject
 * to the browser's same-origin policy), this doesn't need any @surea11y/core
 * engine support: Puppeteer drives every frame
 * via CDP at the automation-process level, not as in-page script, so
 * cross-origin frame.evaluate() already just works -- verified empirically
 * against a real cross-origin iframe, see tests/builder.test.js. Default
 * off, so plain .analyze() keeps returning
 * the single native result object it always has.
 *
 * By default `analyze()` returns every rule's outcome, including
 * `pass`/`notApplicable` -- @surea11y/core's own deliberate "not a
 * violations-only list" design (see ../core/docs/OUTPUT_SCHEMA.md).
 * Opt in to a lighter payload with `.reportOnly(['fail', 'cantTell'])`,
 * which post-filters `checksResults` by `outcome` (applied per-frame when
 * combined with `.frames(true)`, since `checksResults` lives at
 * `results.topFrame` / each `results.frames[i]` in that shape, not at the
 * top level):
 *
 * const results = await new A11yCoreBuilder({ page })
 *   .reportOnly(['fail', 'cantTell'])
 *   .analyze();
 *
 * Opt in to a live `ElementHandle` per occurrence (instead of just a CSS
 * selector string) with `.elementRef(true)`, so you can act on the flagged
 * element directly rather than re-resolving its selector yourself:
 *
 * const results = await new A11yCoreBuilder({ page }).elementRef(true).analyze();
 * const [firstFail] = results.checksResults.filter(r => r.outcome === 'fail');
 * await firstFail.occurrences[0].elementHandle.screenshot({ path: 'flagged.png' });
 *
 * Or let the scan take a picture of each element it flags, with
 * `.screenshots()` (@surea11y/binding-base's, see its README): each
 * occurrence gets a `screenshot` field, the picture (a Buffer, or a file in
 * `dir`) or why there is none. The element is scrolled into view and marked
 * with a box drawn over the page, and the page is put back afterwards; in
 * every frame with `.frames(true)`, including cross-origin ones:
 *
 * const results = await new A11yCoreBuilder({ page })
 *   .screenshots({ dir: 'a11y-shots', padding: 16 })
 *   .analyze();
 * // results.checksResults[i].occurrences[j].screenshot
 * //   -> { path: 'a11y-shots/element-3f9a1c07.png', box: { x, y, width, height } }
 *
 * Register your own rule(s) for just this scan with
 * `.withCustomRules([...])` (@surea11y/core's `engineOptions.customRules`
 * escape hatch -- see ../core/docs/ENGINE_OPTIONS.md). Pass a real,
 * live `runInPage`/
 * `applicability` function -- unlike the raw `.options({ customRules })`
 * passthrough, this method converts them to the function-source string
 * @surea11y/core needs on this side of the page.evaluate() JSON boundary for
 * you, so you don't have to remember to call .toString() yourself:
 *
 * const results = await new A11yCoreBuilder({ page })
 *   .withCustomRules({
 *     id: 'my-org-custom-rule',
 *     meta: { title: 'My custom rule', tags: ['custom'] },
 *     runInPage(ctx) {
 *       const el = ctx.document.querySelector('.my-widget');
 *       return el ? { outcome: 'fail', occurrences: [{ __node: el }] } : { outcome: 'notApplicable', occurrences: [] };
 *     }
 *   })
 *   .analyze();
 *
 * Create one builder per scan. This is a mutable object with no reset
 * between analyze() calls: include()/exclude()/withRules()/disableRules()/
 * withTags()/disableTags()/options()/withCustomRules() all push onto or
 * merge into internal state that persists for the instance's lifetime, so
 * calling one of them again before a second analyze() call accumulates on
 * top of the first scan's scope rather than replacing it (intentional for
 * "call include() several times for one scan" -- see above -- but a footgun
 * if you hold one instance across multiple assertions).
 * reportOnly()/frames()/elementRef()/screenshots() are the exception: each
 * call replaces the previous value rather than merging with it.
 */
class A11yCoreBuilder extends A11yCoreBuilderBase {
  /**
   * @param {{ page: import('puppeteer').Page, url?: string }} opts
   *   `page` must already be navigated to and settled at the URL to scan --
   *   this class does not navigate for you.
   */
  /**
   * Installs @surea11y/core's opt-in internals hook in `page`, so a scan can
   * read the names, states and roles web components set through a private
   * ElementInternals. Call it before page.goto(): Puppeteer runs the script
   * before the page's own scripts in every frame, and again after each
   * navigation (page.evaluateOnNewDocument()). The page already loaded when
   * it is called doesn't get it, nor does a tab the page opens itself.
   * Resolves to what evaluateOnNewDocument() resolves to.
   * @param {import('puppeteer').Page} page
   */
  static installInternalsHook(page) {
    if (!page || typeof page.evaluateOnNewDocument !== 'function') {
      throw new TypeError('A11yCoreBuilder.installInternalsHook() requires a Puppeteer Page (with an .evaluateOnNewDocument() method).');
    }
    return page.evaluateOnNewDocument(internalsHookScript());
  }

  /**
   * Installs @surea11y/core's opt-in listener hook in `page`, so the
   * keyboard rules see the event listeners the page adds from script
   * (`addEventListener`, `el.onclick = fn`), which no page script can list.
   * Without it a `<div role="button">` given a click listener from script
   * goes unjudged. Call it before page.goto(), as installInternalsHook():
   * Puppeteer runs it before the page's own scripts in every frame and
   * after each navigation. Needs @surea11y/core 1.14.0 or later. Resolves
   * to what evaluateOnNewDocument() resolves to.
   * @param {import('puppeteer').Page} page
   */
  static installListenerHook(page) {
    return installHook(page, 'installListenerHook', 'listenerHookScript');
  }

  /**
   * Installs @surea11y/core's opt-in live-region hook in `page`, which
   * records what the page's live regions are given while it runs: the
   * scan then asks about a region added with its text already in it, and
   * A11yCoreBuilder.announcements(page) returns what the page made
   * available to announce. Call it before page.goto(), as
   * installInternalsHook(). Needs @surea11y/core 1.14.0 or later.
   * @param {import('puppeteer').Page} page
   */
  static installLiveRegionHook(page) {
    return installHook(page, 'installLiveRegionHook', 'liveRegionHookScript');
  }

  /**
   * What `page`'s live regions were given since it loaded, as the
   * live-region hook recorded it, in order: `[{ text, politeness, time,
   * order, behindModal, selector }]`, each region named by its selector (and
   * `shadowHostSelectors` inside a shadow root; null for a region that has
   * since left the page). null where installLiveRegionHook(page) wasn't
   * called before the page loaded. What the page made available to
   * announce, not what a screen reader said. A text given to a region
   * behind an open modal dialog, which assistive technology did not get, is
   * listed only with `{ includeBehindModal: true }`, marked `behindModal`.
   * Needs @surea11y/core 1.14.0 or later.
   * @param {import('puppeteer').Page} page
   * @param {{ includeBehindModal?: boolean }} [options]
   * @returns {Promise<Array<object>|null>}
   */
  static announcements(page, options) {
    return new A11yCoreBuilder({ page })._announcementsIn(page, options);
  }

  constructor({ page, url } = {}) {
    super({ url });
    if (!page || typeof page.evaluate !== 'function') {
      throw new Error('A11yCoreBuilder requires { page } (a Puppeteer Page, with an .evaluate() method).');
    }
    this._page = page;
  }

  /**
   * Runs the scan and returns @surea11y/core's native result object.
   * @returns {Promise<object>} see ../core/docs/OUTPUT_SCHEMA.md
   */
  async analyze() {
    const { contextSelector, engineOptions, runOnly } = this._buildEngineArgs();

    // Unlike Playwright's page.evaluate(fn, arg), which only accepts a
    // SINGLE argument (forcing a hand-built single-arg wrapper there --
    // see @surea11y/playwright's own A11yCoreBuilder.js for the full
    // story), Puppeteer's page.evaluate()/frame.evaluate() is genuinely
    // variadic: evaluate<Params extends unknown[], Func>(pageFunction: Func
    // | string, ...args: Params) (confirmed against a real Puppeteer 25.x
    // install's own puppeteer-core/lib/types.d.ts, on the shared abstract
    // Realm class both Page and Frame implement). That means the scan's
    // own 4 positional args can be passed straight through with no
    // wrapper/eval() trick needed -- see ../core/docs/INTEGRATION.md for
    // the documented example this mirrors.
    //
    // An engine error (INVALID_RUN_ONLY, INVALID_CONTEXT_SELECTOR) comes
    // back as a plain object and is thrown here as an EngineError with its
    // `code`; any other error in the page rejects evaluate() as before.
    // url() names the top page only; a frame is named by its own address.
    const top = this._page.mainFrame ? this._page.mainFrame() : null;
    const runInFrame = async (frameOrPage, frameContextSelector, frameOptions = engineOptions) => {
      const isTop = frameOrPage === this._page || frameOrPage === top;
      const ownUrl = typeof frameOrPage.url === 'function' ? frameOrPage.url() : null;
      const frameUrl = isTop ? this._url || ownUrl : ownUrl;
      // withPacks()'s packs, sent only to a document that hasn't run them.
      if (typeof this._registerPacks === 'function') {
        await this._registerPacks((fn, arg) => frameOrPage.evaluate(fn, arg), (script) => frameOrPage.evaluate(script));
      } else {
        // binding-base before 1.9: the script every time.
        const packScript = this._packScript();
        if (packScript) await frameOrPage.evaluate(packScript);
      }
      // The text of the style sheets the frame can't read, fetched from Node
      // (binding-base 1.6.0 and core 1.14.0; nothing with older ones).
      // With the engine kept in the page, the sheets' texts are kept there too:
      // a later scan of the document fetches and sends only new ones.
      const holdStyleSheets = !!engineDelivery && this._fetchStyleSheets !== false;
      // A binding-base with _scanWithStyleSheets() checks the sheets in the
      // scan's own call: one round trip fewer when none is to be fetched.
      const merged = !!engineDelivery && typeof this._scanWithStyleSheets === 'function';
      const scanOptions =
        !merged && typeof this._styleSheetEngineOptions === 'function'
          ? await this._styleSheetEngineOptions(frameOrPage, frameOptions, { heldInPage: holdStyleSheets })
          : frameOptions;
      const result = rethrowEngineError(
        merged
          ? await this._scanWithStyleSheets(
            frameOrPage,
            (fn, arg) => frameOrPage.evaluate(fn, arg),
            engineDelivery,
            { pageUrl: frameUrl, contextSelector: frameContextSelector, engineOptions: scanOptions, runOnly },
            { holdStyleSheets }
          )
          : await scanIn(frameOrPage, frameUrl, frameContextSelector, scanOptions, runOnly, holdStyleSheets)
      );
      this._warnScanGaps(result, '@surea11y/puppeteer', frameOrPage);
      // Right after the frame's scan, before reportOnly(): nothing unless
      // .screenshots() was called.
      if (this._screenshots) await this._screenshotFrame(frameOrPage, result);
      return this._elementRef ? this._attachElementRefs(frameOrPage, result) : result;
    };

    // .conditions() (binding-base 1.6.0): the page as it is, then under each
    // condition, merged into one result.
    if (this._conditions) {
      return this._applyReportOnly(
        await this._scanUnderConditions(() => runInFrame(this._page, contextSelector), this._conditionDriver())
      );
    }

    if (!this._scanFrames) {
      return this._applyReportOnly(await runInFrame(this._page, contextSelector));
    }

    const mainFrame = this._page.mainFrame();
    const topFrame = this._applyReportOnly(await runInFrame(mainFrame, contextSelector));

    // page.frames() includes the main frame itself -- exclude it here since
    // it's already covered by topFrame above, so callers don't have to
    // de-duplicate it themselves out of the frames array.
    const subFrames = this._page.frames().filter((f) => f !== mainFrame);
    // include() scopes the top frame only: each sub-frame is scanned whole,
    // as core's own runa11yCoreAcrossFrames does. The selectors were written
    // against the top document, and since core 1.10.0 a selector that
    // matches nothing scans nothing, so passing them on would leave most
    // frames unscanned.
    // Each frame read as core's own scan across frames reads it
    // (binding-base's frames helpers, 1.7 and later): one the page doesn't
    // show, that is excluded or outside include()'s roots, or that shows
    // nothing is left out; one under aria-hidden is scanned as aria-hidden.
    // A frame inside one inherits how it is read.
    const readings = new Map();
    const readingOf = (frame) => {
      if (!readings.has(frame)) readings.set(frame, this._readFrame(frame, mainFrame, readingOf, engineOptions, contextSelector));
      return readings.get(frame);
    };
    const scanFrame = async (frame) => {
      try {
        const reading = await readingOf(frame);
        if (reading.skipped) return null;
        return this._applyReportOnly(await runInFrame(frame, null, frameEngineOptions(engineOptions, reading)));
      } catch (e) {
        // A frame can detach/navigate away mid-scan, or be a sandboxed
        // frame the browser blocks scripting in -- don't let one bad frame
        // abort the whole multi-frame scan; report it and keep going.
        return {
          url: (typeof frame.url === 'function' ? frame.url() : null),
          error: (e && e.message) || String(e)
        };
      }
    };
    // Frames are scanned a few at a time, each result in the frame's place
    // in page.frames(): a page of 50 small frames took 18 s one by one.
    // Element pictures scroll the page, so with .screenshots() they go one
    // at a time, as before.
    const frames = (await mapInBatches(subFrames, this._screenshots ? 1 : FRAME_CONCURRENCY, scanFrame))
      .filter(Boolean);

    return { topFrame, frames };
  }

  /**
   * How a sub-frame is read: `{ skipped }`, `{ ariaHidden }` or `{}`, from
   * its element in its parent frame and its own document, as core's scan
   * across frames reads it. Without binding-base's frames helpers, every
   * frame is scanned as before.
   */
  async _readFrame(frame, mainFrame, readingOf, engineOptions, contextSelector) {
    if (typeof readFrameElement !== 'function') return {};
    const parent = frame.parentFrame && frame.parentFrame();
    const above = parent && parent !== mainFrame ? await readingOf(parent) : {};
    if (above.skipped) return above;
    let own = {};
    try {
      const handle = await frame.frameElement();
      own = await handle.evaluate(readFrameElement, frameReadingOptions(engineOptions, contextSelector, parent === mainFrame));
      await handle.dispose().catch(() => {});
      if (!own.skipped && (await frame.evaluate(isFrameDocumentEmpty))) own = { skipped: 'empty' };
    } catch (e) {
      own = {};
    }
    return own.skipped ? own : inheritFrameReading(above, own);
  }

  /**
   * Resolves each fail/cantTell occurrence to a live ElementHandle, scoped
   * to frameOrPage's own document (a Puppeteer Page and Frame both expose
   * evaluateHandle()). An occurrence inside a shadow tree is found through
   * its `shadowHostSelectors` (core 1.10.0 and later): its `selector` holds
   * only inside the last host's shadow root, so `frameOrPage.$(selector)`
   * would find another element, or none.
   * Mutates and returns the same result object -- it's a fresh object from
   * this scan, not shared external state.
   */
  /**
   * binding-base's screenshots step for one scanned frame (or the page),
   * with the <iframe>s leading to it: each frame's frameElement(), a handle
   * in its parent, disposed afterwards.
   */
  async _screenshotFrame(frameOrPage, result) {
    const framePath = [];
    const parentOf = (f) => (typeof f.parentFrame === 'function' ? f.parentFrame() : null);
    for (let f = frameOrPage; parentOf(f); f = parentOf(f)) {
      // null when the frame detached after its scan: binding-base fails
      // that frame's pictures.
      const iframe = await f.frameElement().catch(() => null);
      framePath.unshift({ frame: parentOf(f), iframe });
    }
    try {
      await this._captureScreenshots(result, frameOrPage, framePath);
    } finally {
      await Promise.all(framePath.map((step) => (step.iframe ? step.iframe.dispose().catch(() => {}) : null)));
    }
  }

  /** For binding-base's screenshots step: runs `fn(...args)` in the frame. */
  _evaluateInFrame(frameOrPage, fn, args) {
    return frameOrPage.evaluate(fn, ...args);
  }

  /**
   * For binding-base's screenshots step: a PNG of `box`, CSS pixels in the
   * viewport. Puppeteer's clip is relative to the document, so the box is
   * moved by the page's scroll; captureBeyondViewport: false keeps Chrome
   * from laying the page out again for the picture, as the default would.
   */
  _captureBox(box, view) {
    return this._page.screenshot({
      clip: { x: box.x + view.scroll.x, y: box.y + view.scroll.y, width: box.width, height: box.height },
      captureBeyondViewport: false
    });
  }

  /**
   * The driver steps .conditions() scans need: the viewport's width with
   * page.setViewport() (the rest of the viewport kept) and the color scheme
   * with page.emulateMediaFeatures(). Each condition sets both, from the
   * page as it was, so one condition's width or scheme doesn't carry into
   * the next; at the end the viewport goes back, and the page is left dark
   * if it was dark before (a scheme emulated by the caller, or the
   * system's), or with the scheme no longer emulated.
   */
  _conditionDriver() {
    const page = this._page;
    let viewport = null;
    // The scheme a condition without one goes back to: the one the page was
    // in, named, since clearing the emulation would give the system's, which
    // a caller may have emulated away from.
    let baseScheme = 'light';
    // The scheme is emulated, and put back, only when a condition sets one:
    // page.emulateMediaFeatures() needs the DevTools protocol, which Firefox
    // over WebDriver BiDi doesn't have, where setViewport() works.
    const usesScheme = this._conditions.some((c) => c.colorScheme);
    const scheme = (value) => page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value }]);
    return {
      save: async () => {
        const browser = typeof page.browser === 'function' ? page.browser() : null;
        if (usesScheme && browser && browser.cdpSupported === false) {
          throw new Error(
            'A11yCoreBuilder.conditions(): a colorScheme needs the DevTools protocol (Chrome), which this browser does not offer to Puppeteer; ' +
            'scan the widths alone here, or the color schemes in Chrome.'
          );
        }
        const before = await page.evaluate(() => ({
          width: innerWidth,
          height: innerHeight,
          deviceScaleFactor: devicePixelRatio,
          dark: matchMedia('(prefers-color-scheme: dark)').matches
        }));
        viewport = page.viewport() || { width: before.width, height: before.height, deviceScaleFactor: before.deviceScaleFactor };
        baseScheme = before.dark ? 'dark' : 'light';
        return { viewport };
      },
      apply: async (condition) => {
        await page.setViewport({ ...viewport, width: condition.width || viewport.width });
        if (usesScheme) await scheme(condition.colorScheme || baseScheme);
      },
      restore: async (state) => {
        if (!state) return;
        await page.setViewport(state.viewport);
        if (usesScheme) await scheme(baseScheme);
      }
    };
  }

  async _attachElementRefs(frameOrPage, result) {
    if (!Array.isArray(result.checksResults)) return result;
    for (const check of result.checksResults) {
      if (!Array.isArray(check.occurrences) || !check.occurrences.length) continue;
      for (const occurrence of check.occurrences) {
        // Most occurrences carry a concrete element selector, but a page-wide
        // finding with no single target element (e.g. some `manual`/cantTell
        // rules) can carry "" -- not every occurrence resolves to one element,
        // so leave elementHandle null without a round trip to the page.
        occurrence.elementHandle = occurrence.selector
          ? await resolveElementHandle(frameOrPage, occurrence)
          : null;
      }
    }
    return result;
  }
}

// One of core's hook scripts (1.14.0 and later for the listener and
// live-region hooks), registered to run before the page's own scripts.
function installHook(page, method, scriptName) {
  if (!page || typeof page.evaluateOnNewDocument !== 'function') {
    throw new TypeError(`A11yCoreBuilder.${method}() requires a Puppeteer Page (with an .evaluateOnNewDocument() method).`);
  }
  if (typeof core[scriptName] !== 'function') {
    throw new Error(`A11yCoreBuilder.${method}() needs @surea11y/core 1.14.0 or later, which has ${scriptName}().`);
  }
  return page.evaluateOnNewDocument(core[scriptName]());
}

// The occurrence's element as an ElementHandle, or null when it is gone (or
// a shadow host on the way is). A handle to null is disposed, not leaked.
async function resolveElementHandle(frameOrPage, occurrence) {
  const handle = await frameOrPage.evaluateHandle(
    queryOccurrenceElement,
    occurrence.selector,
    occurrence.shadowHostSelectors || null
  );
  const element = handle.asElement();
  if (!element) await handle.dispose();
  return element;
}

module.exports = { A11yCoreBuilder };
