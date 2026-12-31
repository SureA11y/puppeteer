'use strict';

/**
 * Demonstrates the pattern that actually matters for E2E test suites: using
 * A11yCoreBuilder as an accessibility gate inside a real test, not just a
 * standalone script -- see basic-scan.js for that simpler case, and
 * scan-with-pack.js for a scan against a pack.
 *
 * Runner choice: plain `node:test` + `puppeteer`,
 * not `jest-puppeteer` or Vitest. Puppeteer has no first-party test runner
 * the way `@playwright/test` is the obvious default for Playwright, and
 * `node:test` is a zero-new-dependency choice that already matches this
 * project's own test suite (tests/builder.test.js uses it directly against
 * a real launched browser) -- so an E2E example built the same way is a
 * more honest "this is how a real suite would look" than reaching for a
 * runner this project doesn't otherwise use.
 *
 * Run: node --test examples/e2e-test-example.test.js
 */

const test = require('node:test');
const assert = require('node:assert');
const puppeteer = require('puppeteer');
const { A11yCoreBuilder, formatFailures, getScanGaps } = require('../src/index.js');

test('flags real accessibility issues (unlabeled button, missing alt)', async () => {
  const browser = await puppeteer.launch();
  try {
    const page = await browser.newPage();
    await page.goto('data:text/html,<html><body><img src="logo.png"><button></button></body></html>');

    const results = await new A11yCoreBuilder({ page })
      .reportOnly(['fail'])
      .analyze();

    const failedRuleIds = results.checksResults.map((r) => r.ruleId);
    assert.ok(failedRuleIds.includes('img-alt-present'));
    assert.ok(failedRuleIds.includes('button-name-present'));
  } finally {
    await browser.close();
  }
});

test('a scope that matches nothing fails the gate instead of passing it', async () => {
  const browser = await puppeteer.launch();
  try {
    const page = await browser.newPage();
    await page.goto('data:text/html,<html lang="en"><head><title>Example</title></head><body><main><h1>Hello</h1></main></body></html>');

    // '#content' is a typo for 'main': nothing is scanned, so no rule fails.
    const results = await new A11yCoreBuilder({ page }).include('#content').reportOnly(['fail']).analyze();

    assert.strictEqual(results.checksResults.length, 0);
    assert.deepStrictEqual(getScanGaps(results).map((g) => g.kind), ['context-not-found']);
  } finally {
    await browser.close();
  }
});

test('a well-formed page has no accessibility violations', async () => {
  const browser = await puppeteer.launch();
  try {
    const page = await browser.newPage();
    await page.goto(
      'data:text/html,<html lang="en"><head><title>Example</title></head>' +
      '<body><main><h1>Hello</h1><button style="min-width:44px;min-height:44px">Click me</button></main></body></html>'
    );

    const results = await new A11yCoreBuilder({ page })
      .reportOnly(['fail'])
      .analyze();

    // The real assertion shape you'd use as an accessibility gate in CI --
    // formatFailures() turns the result into a readable block (rule,
    // severity, location, hint per occurrence, then what the scan left out
    // and the core release) instead of a bare "not equal to []" diff, so a
    // failure is scannable straight from CI/terminal output. getScanGaps()
    // keeps a scope that matched nothing from passing as a clean page.
    assert.ok(
      results.checksResults.length === 0 && getScanGaps(results).length === 0,
      formatFailures(results)
    );
  } finally {
    await browser.close();
  }
});

test("a page meets a pack's checklist (here, acme-policy-pack.js)", async () => {
  const acmePolicy = require('./acme-policy-pack.js');
  const browser = await puppeteer.launch();
  try {
    const page = await browser.newPage();
    await page.goto(
      'data:text/html,<html lang="en"><head><title>Example</title></head>' +
      '<body><main><h1>Hello</h1><img src="logo.png" alt="Acme"><video src="intro.mp4" autoplay muted></video></main></body></html>'
    );

    const results = await new A11yCoreBuilder({ page })
      .withPacks(acmePolicy)
      .options({ profile: 'acme-web-2026' })
      .reportOnly(['fail'])
      .analyze();

    // A pack that didn't run (its core range, or a page on another core)
    // would otherwise pass here with nothing checked.
    assert.ok(
      results.checksResults.length === 0 && getScanGaps(results).length === 0,
      formatFailures(results)
    );
  } finally {
    await browser.close();
  }
});
