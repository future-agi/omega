/**
 * @module shell/theme-init
 *
 * The inline script at the end of `<head>` that applies the reader's stored choices
 * before the first paint, so a page never flashes the wrong theme or a dismissed banner:
 *
 *   - `omega-docs-theme` = "light" | "dark" sets `data-theme` on <html>; no value means
 *     "system", which the CSS answers with `prefers-color-scheme`;
 *   - `omega-docs-banner` equal to the current banner's id adds the `banner-off` class.
 *
 * assets/js/10-theme.js cycles the theme and 15-banner.js dismisses the banner; both
 * write the same keys. The script counts toward the 12 KB client budget (tests/shell.test.mjs).
 */

import { BANNER } from "./_banner.mjs";

if (BANNER && !/^[\w.-]+$/.test(BANNER.id)) throw new Error(`shell/_banner: BANNER.id ${JSON.stringify(BANNER.id)} must be letters, digits, ".", "_" or "-"`);

export const HEAD_SCRIPT =
  "<script>(function(d){try{var s=localStorage,t=s.getItem('omega-docs-theme');" +
  "if(t==='light'||t==='dark')d.setAttribute('data-theme',t);" +
  (BANNER ? `if(s.getItem('omega-docs-banner')==='${BANNER.id}')d.classList.add('banner-off');` : "") +
  "}catch(e){}})(document.documentElement)</script>";

export const part = {
  slot: "head",
  order: 10,
  render() {
    return HEAD_SCRIPT;
  }
};
