/**
 * Test plumbing for `server-process.test.ts`: loaded with `--import` into a channel server started as
 * its own process. When `OMEGA_DOCS_VENDOR_BASE` is set, every `fetch` to a messaging platform or to
 * the model vendor goes to that local server instead, under `/<original host><original path>`. The
 * adapters in `@omega/gateway` call fixed vendor URLs, so this is how a real process can be pointed
 * at the local stand-in of `vendor-stand-in.ts` without changing the example code a reader copies.
 * With the variable unset it does nothing.
 */
import { markTestFetch } from "@omega/core/testing";

/** The hosts that are sent to the stand-in. */
export const VENDOR_HOSTS: readonly string[] = ["api.telegram.org", "slack.com", "graph.facebook.com", "api.openai.com"];

/** The stand-in URL a vendor URL is sent to, or `undefined` for any other host. */
export function redirectedUrl(base: string, url: URL): string | undefined {
  return VENDOR_HOSTS.includes(url.hostname) ? `${base}/${url.hostname}${url.pathname}${url.search}` : undefined;
}

const base = process.env.OMEGA_DOCS_VENDOR_BASE;
if (base !== undefined && base !== "") {
  const original = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const target = redirectedUrl(base, url);
    return original(target ?? input, init);
  }) as typeof fetch);
}
