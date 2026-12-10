// An entry's generative UI: the built component bundles (listEntryUi, getEntryUiFile) and the one static sandbox
// document (GET /studio/v1/ui-frame) a component runs in. The bundles are the project's own, untrusted code: they are
// only ever served as data for the sandboxed frame to run, with nosniff, and the frame document holds no entry data.
// The frame document is the same bytes for every project and needs no token (a sandboxed frame cannot send one).

import { createHash } from "node:crypto";
import {
  STUDIO_UI_ERROR_MESSAGE, STUDIO_UI_HELLO_MESSAGE, STUDIO_UI_LOAD_MESSAGE, STUDIO_UI_READY_MESSAGE, StudioProtocolError, type StudioEntryUi
} from "@omega/studio-protocol";
import { decodePathSegment } from "../http/body.js";
import { entryFromRoute, loadedEntryFromRoute } from "./entry-lookup.js";
import type { StudioRoute, StudioRouteContext } from "./route.js";

/** The sandbox document's route; the Studio page frames it with sandbox="allow-scripts". */
export const STUDIO_UI_FRAME_PATH = "/studio/v1/ui-frame";

const NONE: StudioEntryUi = { bundles: [], errors: [] };

/**
 * The one inline script. It takes the load's nonce from the host's hello (the first one, from its parent only), answers it
 * with the nonce, and runs the bundle in this document only when the load message carries that nonce. It leaves the nonce
 * on window.__omegaUiNonce, where the frame runtime in the bundle reads it, and every message it posts carries it.
 */
const BOOTSTRAP = `(function(){var nonce=null,done=false;window.addEventListener("message",function(event){`
  + `if(done||event.source!==window.parent)return;var data=event.data;if(data===null||typeof data!=="object")return;`
  + `if(data.type===${JSON.stringify(STUDIO_UI_HELLO_MESSAGE)}){`
  + `if(nonce!==null||typeof data.nonce!=="string"||!/^[0-9a-f]{32}$/.test(data.nonce))return;nonce=data.nonce;`
  + `window.parent.postMessage({type:${JSON.stringify(STUDIO_UI_READY_MESSAGE)},nonce:nonce},"*");return}`
  + `if(nonce===null||data.type!==${JSON.stringify(STUDIO_UI_LOAD_MESSAGE)}||data.nonce!==nonce||typeof data.code!=="string")return;`
  + `done=true;Object.defineProperty(window,"__omegaUiNonce",{value:nonce});`
  + `try{(0,eval)(data.code)}catch(error){window.parent.postMessage({type:${JSON.stringify(STUDIO_UI_ERROR_MESSAGE)},nonce:nonce,`
  + `message:String(error&&error.message||error).slice(0,500)},"*")}})})();`;
const FRAME_HTML = `<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><title>Component</title></head>\n<body><script>${BOOTSTRAP}</script></body></html>\n`;

/** The frame's policy: its one inline script by hash (plus eval for the bundle), no network, no nested frames or forms, framed only by Studio's own page. */
export function studioUiFrameCsp(): string {
  const hash = createHash("sha256").update(BOOTSTRAP).digest("base64");
  return ["default-src 'none'", `script-src 'sha256-${hash}' 'unsafe-eval'`, "style-src 'unsafe-inline'", "img-src data:", "font-src data:",
    "connect-src 'none'", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'self'"].join("; ");
}

function listEntryUi(context: StudioRouteContext): void {
  context.reply.json(200, entryFromRoute(context).ui ?? NONE);
}

const FILE_TYPES = { js: "text/javascript; charset=utf-8", css: "text/css; charset=utf-8" } as const;

function getEntryUiFile(context: StudioRouteContext): void {
  const { entry } = loadedEntryFromRoute(context);
  const file = decodePathSegment(context.params.file ?? "", "file");
  const dot = file.lastIndexOf(".");
  const extension = file.slice(dot + 1);
  const name = file.slice(0, Math.max(dot, 0));
  const bundle = dot > 0 && (extension === "js" || extension === "css") ? entry.ui?.bundles.find((item) => item.name === name) : undefined;
  const text = bundle === undefined ? undefined : extension === "js" ? bundle.js : bundle.css;
  if (bundle === undefined || text === undefined || text === null || (extension !== "js" && extension !== "css")) {
    throw new StudioProtocolError("not_found", "No such UI file", 404, { entryId: entry.id });
  }
  const etag = `"${bundle.hash}-${extension}"`;
  const { res, req } = context;
  const headers = { "cache-control": "public, max-age=31536000, immutable", "x-content-type-options": "nosniff", etag };
  if (req.headers["if-none-match"] === etag) { res.writeHead(304, headers); res.end(); return; }
  // Masked like every body this server sends; the text is the project's own source, never run here.
  const body = Buffer.from((context.reply.redact.ordinary ?? context.reply.redact)(text));
  res.writeHead(200, { ...headers, "content-type": FILE_TYPES[extension], "content-length": String(body.byteLength) });
  res.end(body);
}

function serveFrame({ res }: StudioRouteContext): void {
  const body = Buffer.from(FRAME_HTML);
  res.writeHead(200, {
    "content-type": "text/html; charset=utf-8", "content-length": String(body.byteLength), "cache-control": "no-cache",
    "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "content-security-policy": studioUiFrameCsp()
  });
  res.end(body);
}

export const entryUiRoutes: readonly StudioRoute[] = [
  { method: "GET", path: "/studio/v1/entries/{entryId}/ui", group: "api", operationId: "listEntryUi", handle: listEntryUi },
  { method: "GET", path: "/studio/v1/entries/{entryId}/ui/{file}", group: "api", operationId: "getEntryUiFile", handle: getEntryUiFile },
  { method: "GET", path: STUDIO_UI_FRAME_PATH, group: "ui", handle: serveFrame }
];
