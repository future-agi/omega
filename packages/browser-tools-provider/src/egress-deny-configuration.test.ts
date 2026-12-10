// refusePrivateAddresses puts a proxy in front of a browser the provider launches. A browser it attaches to (a CDP
// endpoint, a container, a trusted attach, a persistent session) is not launched by it, so the option cannot apply:
// the provider throws when it is configured, with a fixed message naming the option, instead of doing nothing.
// A WebKit launch is refused too, since no WebKit run has proved the redirect and literal-address cases.
import { describe, expect, it } from "vitest";

import { createOmegaPlaywrightBrowserToolsProvider, type OmegaBrowserToolsProviderOptions } from "./index.js";
import { INVALID_ADDRESS_RANGE_MESSAGE } from "./private-address.js";

const refusal = (option: string): string => `refusePrivateAddresses cannot be combined with ${option}: it applies to launched browsers only.`;
const endpoint = "http://127.0.0.1:9";

const PATHS: ReadonlyArray<readonly [string, string, OmegaBrowserToolsProviderOptions]> = [
  ["cdpEndpoint", "cdpEndpoint", { cdpEndpoint: endpoint }],
  ["containerResolver", "containerResolver", { containerResolver: { resolve: async () => undefined, peek: () => undefined } as unknown as OmegaBrowserToolsProviderOptions["containerResolver"] }],
  ["trusted attach", "trustedAttachResolver", { attachOnly: true, trustedAttachResolver: async () => ({ cdpEndpoint: endpoint, headers: {} }) } as OmegaBrowserToolsProviderOptions],
  ["persistent session", "persistentCdpSession", { cdpEndpoint: endpoint, persistentCdpSession: { sessionId: "workspace-1" } }]
];

describe("refusePrivateAddresses on a browser the provider does not launch", () => {
  it.each(PATHS)("throws at configuration for %s, naming the option", (_path, option, options) => {
    expect(() => createOmegaPlaywrightBrowserToolsProvider({ ...options, refusePrivateAddresses: true })).toThrow(refusal(option));
  });

  it.each(PATHS)("does not throw for %s when refusePrivateAddresses is false or absent", (_path, _option, options) => {
    expect(() => createOmegaPlaywrightBrowserToolsProvider({ ...options, refusePrivateAddresses: false })).not.toThrow();
    expect(() => createOmegaPlaywrightBrowserToolsProvider({ ...options })).not.toThrow();
  });

  it("names the option when denyRequestUrl is set as well", () => {
    expect(() => createOmegaPlaywrightBrowserToolsProvider({ cdpEndpoint: endpoint, refusePrivateAddresses: true, denyRequestUrl: () => false })).toThrow(refusal("cdpEndpoint"));
  });

  it("accepts a launched browser", () => {
    expect(() => createOmegaPlaywrightBrowserToolsProvider({ refusePrivateAddresses: true })).not.toThrow();
    expect(() => createOmegaPlaywrightBrowserToolsProvider({ refusePrivateAddresses: true, allowedOrigins: ["https://example.test"] })).not.toThrow();
  });
});

describe("refusePrivateAddresses and WebKit", () => {
  it("refuses the launch with a fixed error, before any browser or proxy starts", async () => {
    const provider = createOmegaPlaywrightBrowserToolsProvider({ engine: "webkit", headless: true, screenshot: false, refusePrivateAddresses: true });
    await expect(provider.open({ url: "http://203.0.113.10/" })).rejects.toThrow("refusePrivateAddresses does not support WebKit; use Chromium or Firefox");
    await provider.close();
  });

  it("names neither a missing feature nor a promise of one", async () => {
    const provider = createOmegaPlaywrightBrowserToolsProvider({ engine: "webkit", headless: true, screenshot: false, refusePrivateAddresses: true });
    const error = await provider.open({ url: "http://203.0.113.10/" }).then(() => undefined, (thrown: unknown) => thrown as Error);
    expect(error?.message).not.toMatch(/yet|coming soon|until|always|never/iu);
    await provider.close();
  });
});

describe("refuseAddressRanges configuration", () => {
  it("accepts a list of CIDR ranges with refusePrivateAddresses", () => {
    expect(() => createOmegaPlaywrightBrowserToolsProvider({ refusePrivateAddresses: true, refuseAddressRanges: ["203.0.113.0/24", "2001:db8::/32"] })).not.toThrow();
    expect(() => createOmegaPlaywrightBrowserToolsProvider({ refusePrivateAddresses: true, refuseAddressRanges: [] })).not.toThrow();
  });

  it.each(["10.0.0.0", "10.0.0.0/33", "nope/8", ""])("throws a fixed error at construction for the entry %j", (entry) => {
    expect(() => createOmegaPlaywrightBrowserToolsProvider({ refusePrivateAddresses: true, refuseAddressRanges: [entry] })).toThrow(INVALID_ADDRESS_RANGE_MESSAGE);
  });

  it("throws when the option is not a list", () => {
    expect(() => createOmegaPlaywrightBrowserToolsProvider({ refusePrivateAddresses: true, refuseAddressRanges: "10.0.0.0/8" as unknown as string[] })).toThrow(INVALID_ADDRESS_RANGE_MESSAGE);
  });

  it("refuses a sparse list and a subclass whose map is overridden", () => {
    class Evil extends Array<string> { override map(): never[] { return []; } }
    expect(() => createOmegaPlaywrightBrowserToolsProvider({ refusePrivateAddresses: true, refuseAddressRanges: new Array<string>(1) })).toThrow(INVALID_ADDRESS_RANGE_MESSAGE);
    expect(() => createOmegaPlaywrightBrowserToolsProvider({ refusePrivateAddresses: true, refuseAddressRanges: Evil.from(["garbage"]) })).toThrow(INVALID_ADDRESS_RANGE_MESSAGE);
  });

  it("throws when a non-empty list is set without refusePrivateAddresses, naming both options", () => {
    expect(() => createOmegaPlaywrightBrowserToolsProvider({ refuseAddressRanges: ["10.0.0.0/8"] })).toThrow("refuseAddressRanges needs refusePrivateAddresses: true.");
  });
});
