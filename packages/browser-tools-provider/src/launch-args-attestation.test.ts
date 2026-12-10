// Who can set launchArgsAttestation: only the embedding host, as a function passed to the provider's constructor (or
// through the options it builds the provider from in code). A value parsed from JSON, as a config file, a tool input
// or a model's output would be, is refused at construction, and no browser tool's input schema names the option.
// No browser starts. The live proof that a tool input carrying one is not read is in origin-policy-webrtc-live.test.ts.
import { describe, expect, it } from "vitest";

import { LAUNCH_ARGS_ATTESTATION_TYPE_ERROR } from "./attached-chromium-boundary.js";
import {
  createBrowserToolsForProvider,
  createGovernedBrowserAgent,
  createOmegaBrowserTools,
  createOmegaPlaywrightBrowserToolsProvider
} from "./index.js";

const FROM_JSON = [
  '{"launchArgsAttestation": ["--webrtc-ip-handling-policy=disable_non_proxied_udp", "--proxy-server=http://127.0.0.1:3128"]}',
  '{"launchArgsAttestation": "--enable-automation"}',
  '{"launchArgsAttestation": {"http://127.0.0.1:9222": ["--enable-automation"]}}'
];

describe("launchArgsAttestation", () => {
  it("is refused at construction when it is anything but a function, as every value read from JSON is", () => {
    for (const text of FROM_JSON) {
      const options = JSON.parse(text) as Record<string, unknown>;
      expect(() => createOmegaPlaywrightBrowserToolsProvider(options as never)).toThrow(new TypeError(LAUNCH_ARGS_ATTESTATION_TYPE_ERROR));
      expect(() => createOmegaBrowserTools(options as never)).toThrow(new TypeError(LAUNCH_ARGS_ATTESTATION_TYPE_ERROR));
      expect(() => createGovernedBrowserAgent({ model: "openai:gpt-4o-mini", allowedDomains: ["127.0.0.1"], browser: options as never })).toThrow(
        new TypeError(LAUNCH_ARGS_ATTESTATION_TYPE_ERROR)
      );
    }
  });

  it("is taken from the embedding host as a function", async () => {
    const provider = createOmegaPlaywrightBrowserToolsProvider({ launchArgsAttestation: () => undefined, screenshot: false });
    await provider.close();
  });

  it("is named by no browser tool's input schema, so no tool call can carry it", async () => {
    const provider = createOmegaPlaywrightBrowserToolsProvider({ screenshot: false });
    try {
      const tools = createBrowserToolsForProvider(provider);
      expect(tools.length).toBeGreaterThan(0);
      for (const tool of tools) {
        const schema = JSON.stringify(tool.inputSchema);
        expect(schema).not.toContain("launchArgsAttestation");
        expect(schema).not.toContain("stateDirectory");
      }
    } finally {
      await provider.close();
    }
  });
});
