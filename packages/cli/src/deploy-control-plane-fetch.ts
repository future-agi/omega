import { posix } from "node:path";
import { controlPlaneBase } from "@omega/agent-server";

type DeployFetch = (input: string, init: RequestInit) => Promise<Response>;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;
const BODY_HEADERS = ["content-encoding", "content-language", "content-location", "content-type"];

export class ControlPlaneRedirectError extends Error {
  readonly code = "EDEPLOYREDIRECT";
  constructor() {
    // Neither a response-controlled Location nor request headers belong in diagnostics.
    super("Control-plane redirect refused: require the selected origin and matching deployment route, no URL credentials or ambiguous paths, and at most five redirects.");
    this.name = "ControlPlaneRedirectError";
  }
}

// Prefixes may relocate; only a creation POST with 303 may transition to its resource GET.
// An optional trailing slash is ordinary endpoint canonicalization, not another operation.
function routeId(pathname: string): string | null {
  const match = regExpExec(/^(?:\/[^/]+)*\/workspace\/deployments(?:\/([^/]+))?\/?$/, pathname);
  return match === null ? null : match[1] ?? "";
}

function decodedPath(pathname: string): string {
  // A router may percent-decode before choosing its upstream. URL.pathname alone is not
  // that boundary: encoded separators survive URL parsing, while dot segments can vanish.
  if (regExpTest(/[\\\u0000-\u001f\u007f]/, pathname) || regExpTest(/%(?:2f|5c)/i, pathname)) throw new ControlPlaneRedirectError();
  let decoded: string;
  try { decoded = decodeURIComponent(pathname); } catch { throw new ControlPlaneRedirectError(); }
  if (regExpTest(/[\\\u0000-\u001f\u007f]/, decoded) || regExpTest(/(?:^|\/)\.{1,2}(?:\/|$)/, decoded) ||
    regExpTest(/%(?:25)*(?:2f|5c)/i, decoded) || encodedDotSegment(decoded)) throw new ControlPlaneRedirectError();
  return decoded;
}

function deploymentRoute(pathname: string): string {
  const serializedId = routeId(pathname);
  const normalizedId = routeId(posix.normalize(decodedPath(pathname)));
  if (serializedId === null || normalizedId === null || decodeURIComponent(serializedId) !== normalizedId) {
    throw new ControlPlaneRedirectError();
  }
  return normalizedId;
}

/** One transport for both deployment creation and polling; native fetch must never follow first. */
export function controlPlaneRedirectFetch(
  baseUrl: string, doFetch: DeployFetch = (url, init) => fetch(url, init), options: { readonly refuseRedirectsWithBody?: boolean } = {}
): DeployFetch {
  const base = controlPlaneBase(baseUrl);
  function destination(location: string, from: URL): URL {
    // Inspect the raw path BEFORE WHATWG URL can erase literal/encoded dot segments or
    // turn backslashes into slashes. Queries/fragments are not routing path components.
    const spelling = regExpReplace(location, /[\t\r\n]/g, "").trim();
    const routing = regExpReplace(spelling, /[?#][\s\S]*$/, "");
    if (routing.includes("\\")) throw new ControlPlaneRedirectError();
    const rawPath = regExpReplace(regExpReplace(routing, /^[a-z][a-z\d+.-]*:/i, ""), /^\/\/[^/]*/, "");
    decodedPath(rawPath);
    let url: URL;
    try { url = new URL(location, from); } catch { throw new ControlPlaneRedirectError(); }
    // Check normalized origin (scheme, host, effective port), not a string prefix. Also refuse
    // empty userinfo syntax, which URL.username/password alone would normalize away.
    const userinfo = regExpTest(/^(?:[a-z][a-z\d+.-]*:)?[\\/]{2}[^\\/?#]*@/i, spelling);
    if (url.origin !== base.origin || url.username !== "" || url.password !== "" || userinfo) {
      throw new ControlPlaneRedirectError();
    }
    deploymentRoute(url.pathname);
    return url;
  }
  return async (input, init) => {
    let url = destination(input, base);
    let route = deploymentRoute(url.pathname);
    // A request that carries values (a body) is never redirected: native fetch refuses (redirect: "error"), and so does a transport that answers one.
    const valued = options.refuseRedirectsWithBody === true && init.body !== undefined && init.body !== null;
    let request: RequestInit = { ...init, headers: new Headers(init.headers), redirect: valued ? "error" : "manual" };
    for (let followed = 0; ; followed++) {
      const response = await doFetch(url.href, request);
      if (!REDIRECT_STATUSES.has(response.status)) return response;
      if (valued) {
        try { await response.body?.cancel(); } catch { /* The refusal stands. */ }
        throw new ControlPlaneRedirectError();
      }
      const location = response.headers.get("location");
      // Fetch returns a redirect response with no Location unchanged.
      if (location === null) return response;
      // Release the intermediate response even on refusal; never consume/print its body.
      try { await response.body?.cancel(); } catch { /* Cancellation cannot authorize a redirect. */ }
      if (followed >= MAX_REDIRECTS) throw new ControlPlaneRedirectError();
      const next = destination(location, url);
      route = redirectedRoute(route, deploymentRoute(next.pathname), response.status, request.method ?? "GET");
      const method = (request.method ?? "GET").toUpperCase();
      if (((response.status === 301 || response.status === 302) && method === "POST") ||
        (response.status === 303 && method !== "GET" && method !== "HEAD")) {
        // Fetch HTTP-redirect rules: discard the body and request-body headers only. Same-origin
        // bearer and Idempotency-Key survive, including 307/308's unchanged method and body.
        const headers = new Headers(request.headers);
        for (const header of BODY_HEADERS) headers.delete(header);
        const transformed: RequestInit = { ...request, method: "GET", headers }; delete transformed.body; request = transformed;
      }
      url = next;
    }
  };
}

function redirectedRoute(current: string, next: string, status: number, method: string): string {
  if (current === next) return current;
  // Post/Redirect/Get is the one operation transition: creation selects the new resource.
  // Bind all later hops to that resource id, including another 303 after switching to GET.
  if (status === 303 && method.toUpperCase() === "POST" && current === "" && next !== "") return next;
  throw new ControlPlaneRedirectError();
}

function encodedDotSegment(pathname: string): boolean {
  // A residual escaped dot is unsafe only when the entire segment can become . or .. .
  // Keep nested percent encodings and mixed literal/encoded dots covered, without
  // decoding an opaque id again or treating an embedded escaped dot as traversal.
  return regExpTest(/(?:^|\/)(?:\.|%(?:25)*2e){1,2}(?:\/|$)/i, pathname);
}

// Imported last (imports are hoisted).
import { regExpExec, regExpReplace, regExpTest } from "./own-fields.js";
