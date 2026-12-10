/** A locally fulfilled refusal must not schedule more requests to the refused origin. Chromium
 * requests /favicon.ico for a text/plain document; that late denial can taint the next allowed drive.
 * Keep the refusal inert, including an explicit inline icon, without changing egress enforcement. */
export const ORIGIN_DENIAL_CONTENT_TYPE = "text/html; charset=utf-8";
export const ORIGIN_DENIAL_CSP = "default-src 'none'; img-src data:; base-uri 'none'; form-action 'none'; sandbox";
export const ORIGIN_DENIAL_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>Navigation blocked</title><link rel="icon" href="data:,"></head><body>Blocked by managed browser allowed-origin policy.</body></html>`;
