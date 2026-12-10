// deniedOrigins and blockIpLiterals: construction rules and the URL matching, without a browser. The live tests in
// origin-deny-lists-live.test.ts prove the same policy on every request type of a real Chromium.
import { describe, expect, it } from "vitest";

import {
  canonicalBrowserDeniedOrigins,
  createOmegaPlaywrightBrowserToolsProvider,
  isBrowserUrlAllowed
} from "./index.js";

const BAD_ENTRY = "Browser denied origins must be exact credential-free HTTP(S) origins or *.host patterns.";
const NOT_ARRAY = "Browser denied origins must be an array of exact HTTP(S) origins or *.host patterns.";

describe("deniedOrigins construction", () => {
  it("canonicalizes exact origins and subdomain patterns, sorted and de-duplicated", () => {
    expect(canonicalBrowserDeniedOrigins(["https://B.test", "*.Example.TEST", "https://b.test:443", "http://a.test:8080", "*.example.test"]))
      .toEqual(["*.example.test", "http://a.test:8080", "https://b.test"]);
    expect(canonicalBrowserDeniedOrigins(["*.bücher.test"])).toEqual(["*.xn--bcher-kva.test"]);
    expect(canonicalBrowserDeniedOrigins([])).toEqual([]);
  });

  it.each([
    "", " https://a.test", "ftp://a.test", "a.test", "https://a.test/path", "https://a.test/?q=1", "https://a.test/#x",
    "https://user:pw@a.test", "https://a.test\\", "*.", "*", "**.a.test", "*.a.test:8080", "*.a.test/x", "https://*.a.test",
    "*.*.a.test", "a*.a.test", "*.203.0.113.5", "*.[2001:db8::1]", "*. a.test", "*.a b.test"
  ])("refuses the bad entry %j with a fixed error", (entry) => {
    expect(() => canonicalBrowserDeniedOrigins([entry])).toThrow(BAD_ENTRY);
  });

  it("refuses a non-array and a non-string entry with fixed errors", () => {
    expect(() => canonicalBrowserDeniedOrigins("https://a.test" as unknown as string[])).toThrow(NOT_ARRAY);
    expect(() => canonicalBrowserDeniedOrigins([42 as unknown as string])).toThrow(BAD_ENTRY);
  });

  it("the provider validates deniedOrigins and blockIpLiterals when it is created", () => {
    expect(() => createOmegaPlaywrightBrowserToolsProvider({ deniedOrigins: ["https://a.test/path"] })).toThrow(BAD_ENTRY);
    expect(() => createOmegaPlaywrightBrowserToolsProvider({ deniedOrigins: "https://a.test" as unknown as string[] })).toThrow(NOT_ARRAY);
    expect(() => createOmegaPlaywrightBrowserToolsProvider({ blockIpLiterals: "yes" as unknown as boolean })).toThrow("blockIpLiterals must be a boolean.");
    expect(() => createOmegaPlaywrightBrowserToolsProvider({ deniedOrigins: ["https://a.test", "*.b.test"], blockIpLiterals: true })).not.toThrow();
  });
});

describe("deny matching", () => {
  const denied = ["https://bad.test", "http://bad.test:8080", "*.wild.test"];
  const refused = (url: string, allowed: readonly string[] | undefined = undefined, blockIpLiterals = false): boolean =>
    !isBrowserUrlAllowed(url, allowed, { deniedOrigins: denied, blockIpLiterals });

  it("refuses an exact denied origin and carries every other origin, with no allow list", () => {
    expect(refused("https://bad.test/page?x=1#y")).toBe(true);
    expect(refused("http://bad.test:8080/")).toBe(true);
    expect(refused("http://bad.test/")).toBe(false); // another scheme and port is another origin
    expect(refused("https://bad.test:8443/")).toBe(false);
    expect(refused("https://good.test/")).toBe(false);
    expect(refused("https://notbad.test/")).toBe(false);
    expect(refused("https://bad.test.good.test/")).toBe(false);
  });

  it("matches case, a trailing dot, userinfo, IDNA and default-port spellings of the same origin", () => {
    expect(refused("HTTPS://BAD.TEST/")).toBe(true);
    expect(refused("https://bad.test./")).toBe(true);
    expect(refused("https://bad.test:443/")).toBe(true);
    expect(refused("https://user:pw@bad.test/")).toBe(true);
    expect(refused("https://bad%2Etest/")).toBe(true);
    expect(refused("https://ＢＡＤ.test/")).toBe(true);
    expect(isBrowserUrlAllowed("https://bücher.test/", undefined, { deniedOrigins: ["https://xn--bcher-kva.test"] })).toBe(false);
    expect(isBrowserUrlAllowed("https://xn--bcher-kva.test/", undefined, { deniedOrigins: ["https://bücher.test"] })).toBe(false);
  });

  it("a *.host pattern refuses every subdomain, on any scheme, port or depth, and not the apex", () => {
    expect(refused("https://a.wild.test/")).toBe(true);
    expect(refused("http://a.b.wild.test:9000/")).toBe(true);
    expect(refused("https://A.WILD.test./")).toBe(true);
    expect(refused("wss://a.wild.test/socket")).toBe(true);
    expect(refused("https://wild.test/")).toBe(false);
    expect(refused("https://awild.test/")).toBe(false);
    expect(refused("https://a.wild.test.good.test/")).toBe(false);
  });

  it("refuses a WebSocket to a denied origin by the origin it upgrades from", () => {
    expect(refused("wss://bad.test/socket")).toBe(true);
    expect(refused("ws://bad.test:8080/socket")).toBe(true);
    expect(refused("ws://bad.test/socket")).toBe(false);
  });

  it("a denied origin wins over an allowed one, and an unlisted origin stays refused by the allow list", () => {
    expect(refused("https://bad.test/", ["https://bad.test", "https://good.test"])).toBe(true);
    expect(refused("https://a.wild.test/", ["https://a.wild.test"])).toBe(true);
    expect(refused("https://good.test/", ["https://bad.test", "https://good.test"])).toBe(false);
    expect(refused("https://other.test/", ["https://good.test"])).toBe(true);
  });

  it("blockIpLiterals refuses IPv4 and IPv6 hosts in every spelling the URL parser accepts", () => {
    for (const url of [
      "http://203.0.113.5/", "http://203.0.113.5:8080/", "http://[2001:db8::1]/", "http://[2001:DB8:0:0:0:0:0:1]:9/",
      "http://3405803781/", "http://0xCB007105/", "http://0xcb.0x0.0x71.0x5/", "http://0313.0.0161.05/", "http://203.0.113.5./",
      "http://203.113.5/", "http://127.1/", "http://[::1]/", "http://[::ffff:203.0.113.5]/", "ws://203.0.113.5/s", "wss://[2001:db8::1]/s",
      "https://user:pw@203.0.113.5/"
    ]) {
      expect(refused(url, undefined, true), url).toBe(true);
    }
    for (const url of ["http://localhost/", "http://good.test/", "http://203.0.113.5.good.test/", "http://a1.test/", "https://0x.test/"]) {
      expect(refused(url, undefined, true), url).toBe(false);
    }
  });

  it("blockIpLiterals refuses an IP literal even when allowedOrigins lists it, and does nothing when false", () => {
    expect(refused("http://203.0.113.5/", ["http://203.0.113.5"], true)).toBe(true);
    expect(refused("http://203.0.113.5/", ["http://203.0.113.5"], false)).toBe(false);
    expect(refused("http://203.0.113.5/", undefined, false)).toBe(false);
  });

  it("refuses a URL it cannot parse when a deny rule is set, and keeps other schemes as before", () => {
    expect(refused("http://[bad")).toBe(true);
    expect(refused("about:blank")).toBe(false);
    expect(refused("data:text/plain,x")).toBe(false);
  });

  it("refuses a blob:, filesystem: or view-source: URL that wraps a denied origin or an IP literal", () => {
    for (const url of ["blob:https://bad.test/uuid", "filesystem:https://a.wild.test/temporary/x", "view-source:https://bad.test/", "blob:http://203.0.113.5/id"]) {
      expect(refused(url, undefined, true), url).toBe(true);
    }
    expect(refused("blob:https://good.test/uuid", undefined, true)).toBe(false);
    expect(refused("view-source:https://good.test/", undefined, true)).toBe(false);
  });

  it("without any rule or allow list nothing is refused, as before", () => {
    expect(isBrowserUrlAllowed("http://203.0.113.5/", undefined)).toBe(true);
    expect(isBrowserUrlAllowed("http://203.0.113.5/", undefined, {})).toBe(true);
    expect(isBrowserUrlAllowed("http://a.test/", ["http://a.test"])).toBe(true);
    expect(isBrowserUrlAllowed("http://b.test/", ["http://a.test"])).toBe(false);
  });
});
