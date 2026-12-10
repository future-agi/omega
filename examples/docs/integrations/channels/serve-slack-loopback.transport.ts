// Test-only preload for the serve process. The channel JSON still uses Slack's fixed endpoints.
import { installNetworkGuard, markTestFetch } from "@omega/core/testing";

export function slackLoopbackFetch(base: string, transport: typeof fetch): typeof fetch {
  const target = new URL(base);
  if (target.protocol !== "http:" || target.hostname !== "127.0.0.1" || target.origin !== base) {
    throw new Error("Expected a 127.0.0.1 HTTP origin for the Slack stand-in");
  }
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const api = url.origin === "https://slack.com" && url.pathname.startsWith("/api/");
    const upload = url.origin === "https://files.slack.com" && url.pathname === "/upload/report";
    if (!api && !upload && (url.protocol !== "http:" || url.hostname !== "127.0.0.1")) {
      throw new Error("Slack loopback fixture blocked a non-loopback fetch");
    }
    const request = new Request(input, { ...init, redirect: "error" });
    return transport(api || upload ? new Request(`${base}${url.pathname}${url.search}`, request) : request);
  };
}

const base = process.env.OMEGA_DOCS_SLACK_LOOPBACK_ORIGIN;
if (base !== undefined) {
  installNetworkGuard();
  globalThis.fetch = markTestFetch(slackLoopbackFetch(base, globalThis.fetch));
}
