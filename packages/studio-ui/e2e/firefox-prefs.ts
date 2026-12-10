// Firefox as the e2e suite launches it (harness.ts launchEngine). One concern: Playwright's Firefox driver (Juggler,
// Playwright 1.60, firefox-1532) loses a page that Cross-Origin-Opener-Policy moves to a new process. The Studio page is
// served with `cross-origin-opener-policy: same-origin` (packages/studio/src/routes/ui-assets.ts), so every new tab's
// first load of it is a process switch in Firefox; about 1 in 20 of those, Playwright's calls into the page never come
// back (`waitForSelector` times out on an element that is drawn, a main-world `evaluate` hangs) while the page itself
// keeps running. That was the full Firefox run's one failure (audit-restart.spec.ts V1: 30 s on Home's `entries-home`,
// which was visible). It is the driver's, not the page's, and not Studio code's: a page of one div with no script hangs
// the same way with that header (33 of 600 rounds) and never without it (0 of 600 each, with and without the page's
// own replaceState and hash change); with this pref, the same page with the header hangs 0 of 600
// (s1-u2-fix6-evidence/probes/ffhang-control-*.txt, scripts/probe-ffhang-control*.mjs).
//
// So the test browser keeps Firefox's COOP off: the header then makes no process switch. Nothing in the e2e suite tests
// what COOP itself does (no spec opens a window or reads an opener), and omega dev still sends the header; only this
// browser does not act on it. Chromium and WebKit are launched as they come, COOP on.

/** Firefox prefs for every e2e launch: no Cross-Origin-Opener-Policy process switch (see above). */
export const FIREFOX_E2E_PREFS: Readonly<Record<string, boolean>> = { "browser.tabs.remote.useCrossOriginOpenerPolicy": false };
