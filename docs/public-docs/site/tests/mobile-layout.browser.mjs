#!/usr/bin/env node
// Run only on a cloud VM, against a built docs site. No external requests allowed.
// node mobile-layout.browser.mjs <built-site> <evidence-directory>
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, readdir, mkdir, writeFile, appendFile } from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium, firefox } = require(process.env.OMEGA_LOCAL_PLAYWRIGHT || '/opt/omega-runner/playwright/node_modules/playwright');
const [siteArg, outArg] = process.argv.slice(2);
assert(siteArg && outArg, 'Pass built-site and evidence-directory');
const site = path.resolve(siteArg), out = path.resolve(outArg);
await mkdir(out, { recursive: true });
const failures = [], visits = [], drawers = [], screenshots = [], blocked = [];
const server = createServer(async (req, res) => {
  try {
    const pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    const file = path.resolve(site, '.' + pathname);
    if (!file.startsWith(site + path.sep)) { res.writeHead(403).end(); return; }
    const body = await readFile(file);
    const types = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png' };
    res.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream' }).end(body);
  } catch { res.writeHead(404).end(); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
async function htmlFiles(dir, prefix = '') {
  const result = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const relative = path.posix.join(prefix, entry.name);
    if (entry.isDirectory()) result.push(...await htmlFiles(path.join(dir, entry.name), relative));
    else if (entry.name.endsWith('.html')) result.push(relative);
  }
  return result.sort();
}
const routes = await htmlFiles(site);
function check(ok, scope, detail) { if (!ok) failures.push({ scope, detail }); }
function slug(route) { return route.replace(/[^a-zA-Z0-9_-]/g, '_'); }
async function settle(page) {
  await page.evaluate(() => document.fonts.ready);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}
async function measure(page) {
  return page.evaluate(() => ({
    width: innerWidth, scrollWidth: document.documentElement.scrollWidth,
    bodyWidth: document.body.scrollWidth, background: getComputedStyle(document.body).backgroundColor,
    offenders: [...document.querySelectorAll('article a,.pager a')].map(el => {
      const r = el.getBoundingClientRect();
      return { text: el.textContent.trim().slice(0, 140), x: r.x, right: r.right, width: r.width };
    }).filter(r => r.right > innerWidth + 1)
  }));
}
async function drawerState(page) {
  return page.locator('nav.side').evaluate(el => {
    const visible = [...el.querySelectorAll('a[href]')].filter(a => a.getClientRects().length);
    const last = visible.at(-1), r = last.getBoundingClientRect(), box = el.getBoundingClientRect();
    return {
      top: box.top, bottom: box.bottom, height: box.height, clientHeight: el.clientHeight,
      scrollHeight: el.scrollHeight, scrollTop: el.scrollTop, windowY: scrollY,
      overflow: getComputedStyle(el).overflowY, overscroll: getComputedStyle(el).overscrollBehaviorY,
      documentOverflow: getComputedStyle(document.documentElement).overflowY,
      last: { href: last.href, text: last.textContent.trim(), x: r.x, y: r.y, right: r.right, bottom: r.bottom },
      focusedInside: el.contains(document.activeElement)
    };
  });
}
async function openDrawer(page) {
  await page.locator('#menu-toggle').click();
  await page.waitForTimeout(250);
}
async function scrollDrawerToEnd(page) {
  await page.mouse.move(180, 700);
  // Firefox caps one wheel event to roughly a viewport. Use repeated real input,
  // not an enormous delta or a programmatic scroll that bypasses user behavior.
  for (let attempt = 0; attempt < 20; attempt++) {
    await page.mouse.wheel(0, 960);
    await page.waitForTimeout(200);
    const state = await drawerState(page);
    if (state.scrollTop + state.clientHeight >= state.scrollHeight - 1) break;
  }
}
try {
  for (const [engine, type] of [['chromium', chromium], ['firefox', firefox]]) {
    const browser = await type.launch({ headless: true });
    try {
      const context = await browser.newContext({ viewport: { width: 390, height: 960 }, colorScheme: 'light', reducedMotion: 'reduce', serviceWorkers: 'block' });
      await context.route('**/*', route => {
        if (new URL(route.request().url()).origin === origin) return route.continue();
        blocked.push({ engine, url: route.request().url() });
        return route.abort('blockedbyclient');
      });
      const page = await context.newPage();
      page.on('pageerror', error => failures.push({ scope: `${engine}/pageerror`, detail: error.message }));
      for (const route of routes) {
        const response = await page.goto(`${origin}/${route}`, { waitUntil: 'load' });
        await settle(page);
        const row = { engine, route, status: response.status(), ...await measure(page) };
        visits.push(row);
        await appendFile(path.join(out, 'crawl.jsonl'), JSON.stringify(row) + '\n');
        check(row.status === 200, `${engine}/${route}`, `HTTP ${row.status}`);
        check(row.scrollWidth <= 390, `${engine}/${route}`, `scrollWidth=${row.scrollWidth} > 390`);
      }
      for (const route of ['memory/index.html', 'tutorials/terminal-agent.html', 'integrations/robotics/ros2-options.html', 'reference/sdk/index.html']) {
        await page.goto(`${origin}/${route}`);
        await openDrawer(page);
        const before = await drawerState(page);
        await scrollDrawerToEnd(page);
        const wheel = await drawerState(page);
        const scope = `${engine}/drawer/${route}`;
        check(wheel.height <= 960 && wheel.top >= 0 && wheel.bottom <= 960, scope, `drawer not viewport-bound: ${wheel.height}`);
        check(wheel.scrollTop > 0 && wheel.scrollHeight > wheel.clientHeight, scope, 'drawer has no working internal wheel scroll');
        check(wheel.overscroll === 'contain', scope, 'drawer does not contain overscroll');
        check(wheel.documentOverflow === 'hidden', scope, 'open drawer does not lock document');
        check(wheel.last.y >= 0 && wheel.last.bottom <= 960, scope, 'last link not reachable after wheel scroll');
        const screenshot = `${engine}-${slug(route)}-drawer.png`;
        await page.screenshot({ path: path.join(out, screenshot) });
        screenshots.push(screenshot);
        // End must reach the same bottom without relying on Playwright auto-scroll.
        await page.locator('.side-close').focus();
        await page.keyboard.press('End');
        await page.waitForTimeout(350);
        const end = await drawerState(page);
        check(end.scrollTop > 0 && end.last.bottom <= 960, scope, 'End cannot reach the last navigation link');
        // Test the existing trap in both directions and Escape/refocus, without changing JS.
        await page.locator('nav.side').evaluate(el => {
          [...el.querySelectorAll('a[href],button,summary')].filter(item => item.getClientRects().length).at(-1).focus();
        });
        await page.keyboard.press('Tab');
        const wrappedFirst = await page.locator('nav.side').evaluate(el => document.activeElement === [...el.querySelectorAll('a[href],button,summary')].find(item => item.getClientRects().length));
        check(wrappedFirst, scope, 'Tab does not wrap to first drawer control');
        await page.keyboard.press('Shift+Tab');
        const wrappedLast = await page.locator('nav.side').evaluate(el => document.activeElement === [...el.querySelectorAll('a[href],button,summary')].filter(item => item.getClientRects().length).at(-1));
        check(wrappedLast, scope, 'Shift+Tab does not wrap to last drawer control');
        await page.keyboard.press('Escape');
        check(await page.locator('#menu-toggle').evaluate(el => el === document.activeElement && el.getAttribute('aria-expanded') === 'false'), scope, 'Escape does not close and restore focus');
        await openDrawer(page);
        await page.locator('.side-close').click();
        check(await page.locator('#menu-toggle').getAttribute('aria-expanded') === 'false', scope, 'close button does not close');
        await openDrawer(page);
        await page.locator('.backdrop').click({ position: { x: 370, y: 500 } });
        check(await page.locator('#menu-toggle').getAttribute('aria-expanded') === 'false', scope, 'backdrop does not close');
        await openDrawer(page);
        await scrollDrawerToEnd(page);
        const clickState = await drawerState(page);
        let activated = false;
        if (clickState.last.y >= 0 && clickState.last.bottom <= 960) {
          await Promise.all([
            page.waitForURL(clickState.last.href, { waitUntil: 'load' }),
            page.mouse.click((clickState.last.x + clickState.last.right) / 2, (clickState.last.y + clickState.last.bottom) / 2)
          ]);
          activated = page.url() === clickState.last.href && await page.locator('#menu-toggle').getAttribute('aria-expanded') === 'false';
        }
        check(activated, scope, `last link not activated: ${clickState.last.text}`);
        const row = { engine, route, before, wheel, end, wrappedFirst, wrappedLast, activated, target: clickState.last.href.replace(origin, '') };
        drawers.push(row);
        await appendFile(path.join(out, 'drawers.jsonl'), JSON.stringify(row) + '\n');
      }
      for (const route of ['index.html', 'reference/sdk-api.html', 'reference/sdk/OMEGA_MANAGED_TASK_EVENT_TYPES.html', 'integrations/robotics/ros2-options.html']) {
        await page.setViewportSize({ width: 1440, height: 960 });
        await page.goto(`${origin}/${route}`);
        await settle(page);
        const desktop = await measure(page);
        check(desktop.scrollWidth <= 1440, `${engine}/desktop/${route}`, 'desktop horizontal overflow');
        const shot = `${engine}-1440-${slug(route)}-light.png`;
        await page.screenshot({ path: path.join(out, shot) });
        screenshots.push(shot);
        if (route !== 'index.html') {
          await page.locator('.pager').scrollIntoViewIfNeeded();
          const pagerShot = `${engine}-1440-${slug(route)}-pager.png`;
          await page.screenshot({ path: path.join(out, pagerShot) });
          screenshots.push(pagerShot);
        }
      }
      await page.setViewportSize({ width: 390, height: 960 });
      await page.emulateMedia({ colorScheme: 'dark' });
      for (const route of ['memory/index.html', 'reference/sdk/OMEGA_MANAGED_TASK_EVENT_TYPES.html']) {
        await page.goto(`${origin}/${route}`);
        await settle(page);
        const dark = await measure(page);
        check(dark.background === 'rgb(15, 17, 21)', `${engine}/dark/${route}`, `not dark: ${dark.background}`);
        check(dark.scrollWidth <= 390, `${engine}/dark/${route}`, `dark overflow: ${dark.scrollWidth}`);
        const shot = `${engine}-390-${slug(route)}-dark.png`;
        await page.screenshot({ path: path.join(out, shot) });
        screenshots.push(shot);
      }
      await context.close();
    } finally { await browser.close(); }
  }
} finally { await new Promise(resolve => server.close(resolve)); }
check(blocked.length === 0, 'network', `${blocked.length} blocked external request attempts`);
const result = { routes: routes.length, visits: visits.length, overflow: visits.filter(v => v.scrollWidth > 390), drawers, blocked, screenshots, failures };
await writeFile(path.join(out, 'summary.json'), JSON.stringify(result, null, 2) + '\n');
console.log(JSON.stringify({ routes: routes.length, visits: visits.length, overflow: result.overflow.length, drawers: drawers.length, failures: failures.length }));
process.exitCode = failures.length ? 1 : 0;
