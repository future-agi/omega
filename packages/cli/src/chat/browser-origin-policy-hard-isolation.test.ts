import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { EchoModelProvider } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";

// The isolated headless browser is built from the run's allowed-origin list alone (`OMEGA_TUI_SIM_ALLOWED_BROWSER_ORIGINS`);
// `config.browser` does not reach it. The policy the tool runtime hands to the surface attestation must be that enforced
// policy, not the config's.
vi.mock("@omega/browser-tools-provider", () => ({ createOmegaBrowserTools: vi.fn(() => []) }));

import { surfaceBrowserOriginPolicy, type ChatBrowserOriginPolicy } from "./browser-origin-policy.js";
import { createChatToolRuntime } from "./tool-runtime.js";

const TEST_IMAGE_ID = `sha256:${"a".repeat(64)}`;
const CONFIG_BROWSER = { deniedOrigins: ["https://ads.example.test"], blockIpLiterals: true } as const;

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function isolatedRuntime(origins: readonly string[], extra: { readonly browserOriginPolicy?: ChatBrowserOriginPolicy } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "omega-isolation-origin-policy-"));
  roots.push(root);
  const workspaceRoot = path.join(root, "workspace");
  await mkdir(workspaceRoot);
  return createChatToolRuntime({
    provider: new EchoModelProvider(),
    config: { browser: CONFIG_BROWSER },
    ...extra,
    workspaceRoot,
    io: {
      env: {
        OMEGA_TUI_SIM_HARD_ISOLATION: "1",
        OMEGA_TUI_SIM_SANDBOX_IMAGE: TEST_IMAGE_ID,
        OMEGA_TUI_SIM_ALLOWED_TOOLS: JSON.stringify(["browser_open"]),
        OMEGA_TUI_SIM_ALLOWED_BROWSER_ORIGINS: JSON.stringify(origins),
        OMEGA_TUI_SIM_SANDBOX_ENV: "{}",
        OMEGA_TUI_SIM_ISOLATION_RECEIPT: path.join(root, "isolation-receipt.json")
      }
    },
    json: true,
    isTty: false,
    benchmarkIdentity: { solo: true, sharedBrain: false, sessionId: "benchmark-session", projectId: "benchmark-project" },
    hardIsolationPreflight: async () => ({ imageId: TEST_IMAGE_ID, securityVerified: true }),
    buildBaseTools: () => [],
    loadMcpTools: async () => ({ tools: [], notes: [], diagnostics: [] })
  });
}

describe("hard-isolation tool runtime: the browser origin policy it reports", () => {
  it("is the run's allowed-origin list, with the config's deny list and IP-literal block absent because they are not enforced", async () => {
    const runtime = await isolatedRuntime(["https://example.test"]);
    try {
      expect(runtime.hardIsolationProven).toBe(true);
      expect(runtime.browserOriginPolicy).toEqual({ allowedOrigins: ["https://example.test"], deniedOrigins: [], blockIpLiterals: false });
      expect(surfaceBrowserOriginPolicy(runtime.browserOriginPolicy)).toEqual({ kind: "allowlist", origins: ["https://example.test"] });
    } finally {
      await runtime.dispose();
    }
  });

  it("states any origin when the run allows `*`", async () => {
    const runtime = await isolatedRuntime(["*"]);
    try {
      expect(runtime.browserOriginPolicy).toEqual({ allowedOrigins: null, deniedOrigins: [], blockIpLiterals: false });
      expect(surfaceBrowserOriginPolicy(runtime.browserOriginPolicy)).toEqual({ kind: "unrestricted" });
    } finally {
      await runtime.dispose();
    }
  });

  it("states no allowed origin when the run lists none", async () => {
    const runtime = await isolatedRuntime([]);
    try {
      expect(runtime.browserOriginPolicy).toEqual({ allowedOrigins: [], deniedOrigins: [], blockIpLiterals: false });
    } finally {
      await runtime.dispose();
    }
  });

  it("does not let a caller-supplied policy replace the enforced one", async () => {
    const supplied: ChatBrowserOriginPolicy = { allowedOrigins: null, deniedOrigins: ["https://ads.example.test"], blockIpLiterals: true };
    const runtime = await isolatedRuntime(["https://example.test"], { browserOriginPolicy: supplied });
    try {
      expect(runtime.browserOriginPolicy).not.toBe(supplied);
      expect(runtime.browserOriginPolicy).toEqual({ allowedOrigins: ["https://example.test"], deniedOrigins: [], blockIpLiterals: false });
    } finally {
      await runtime.dispose();
    }
  });
});
