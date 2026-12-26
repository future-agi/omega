import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { builtinModelRegistry, type ModelRequest } from "@omega/core";
import { describe, expect, it, vi } from "vitest";
import { resolveConnectBackend } from "../../connect/backend.js";
import { resetModelRegistryCache } from "../../connect/model-registry-overlay.js";
import { RedactedSecret } from "../../connect/redacted-secret.js";
import { OmegaConnectStore } from "../../connect/store.js";
import { VENDOR_PROFILES } from "../../connect/vendor-metadata.js";
import {
  OAUTH_PROVIDER_MENU_ENTRIES,
  oauthMethodToVendor,
  providerSignInMethods,
  oauthProviderMenuEntries,
  vendorToOAuthMethod,
} from "./auth-menu-offers.js";
import { modelsForVendor } from "./model-catalog.js";

describe("Azure CLI sign-in menu", () => {
  it("offers Azure OpenAI / AI Services through the official Azure CLI path", () => {
    expect(vendorToOAuthMethod("azure")).toBe("oauth-azure");
    expect(oauthMethodToVendor("oauth-azure")).toBe("azure");
    expect(OAUTH_PROVIDER_MENU_ENTRIES).toContainEqual(
      expect.objectContaining({
        vendor: "azure",
        method: "oauth-azure",
        label: "Azure OpenAI / AI Services (Azure CLI)",
      }),
    );
    expect(providerSignInMethods("azure")).toContainEqual(
      expect.objectContaining({
        kind: "oauth",
        command: "omega auth login --azure --reuse",
      }),
    );
  });
});

describe("what works on each sign-in route", () => {
  const page = readFileSync(
    new URL("../../../../../docs/public-docs/chat/setup-and-login.md", import.meta.url),
    "utf8",
  );
  const table = page.slice(page.indexOf("### What works on each route"), page.indexOf("- **Images:**"));
  const rows = table.split("\n").filter((line) => line.startsWith("| `"));

  it("the docs table says what the sign-in menu says", () => {
    for (const { vendor, coverage } of oauthProviderMenuEntries({})) {
      const row = rows.filter((line) => line.split("|")[1]!.includes(`\`${vendor}\``));
      expect(row, vendor).toHaveLength(1);
      expect(row[0]!.split("|").slice(2, 6).map((cell) => cell.trim()), vendor).toEqual([
        "yes",
        coverage.tools,
        coverage.images,
        coverage.modelList,
      ]);
    }
  });

  it("does not call a model the person added a catalog", () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-route-models-"));
    vi.stubEnv("OMEGA_HOME", home);
    try {
      writeFileSync(
        path.join(home, "models.json"),
        JSON.stringify({ version: 1, models: [{ id: "my-bot", provider: "poe", contextWindow: 50_000 }] }),
      );
      resetModelRegistryCache();
      const label = (vendor: string) =>
        oauthProviderMenuEntries({}).find((entry) => entry.vendor === vendor)?.coverage.modelList;
      expect(modelsForVendor("poe", VENDOR_PROFILES.poe.defaultModel, "oauth")).toContain("my-bot");
      expect(label("poe")).toBe("default + custom id");
      expect(label("xai")).toBe("catalog");
    } finally {
      vi.unstubAllEnvs();
      resetModelRegistryCache();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("claims tools and images only where the route sends them", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-route-images-"));
    try {
      const env = { OMEGA_HOME: home, SNOWFLAKE_ACCOUNT: "acct" };
      const store = new OmegaConnectStore({ dir: home, env });
      const registry = builtinModelRegistry();
      const api: Record<string, { models: Record<string, unknown> }> = {};
      const routes = oauthProviderMenuEntries({}).flatMap(({ vendor, coverage }) =>
        // Vertex reads its project from Google Cloud, Azure its deployment, Claude Code runs another program.
        vendor === "claude-code" || vendor === "vertex" || vendor === "azure" ? [] : [{ vendor, coverage }],
      );
      // A catalog that says every default model reads images.
      for (const { vendor } of routes) {
        const id = registry.provider(vendor === "openai-chatgpt" ? "openai" : vendor)?.catalogProviderId;
        const model = VENDOR_PROFILES[vendor].defaultModel;
        if (id !== undefined)
          (api[id] ??= { models: {} }).models[model] = { modalities: { input: ["text", "image"] } };
        await store.acknowledgeTos("2026-12-15T00:00:00.000Z", vendor);
        await store.setCredential({
          vendor,
          authMode: "oauth",
          secret: new RedactedSecret("fixture-token", `${vendor}-oauth`),
          source: "login",
          expiresAt: 4_102_444_800_000,
          meta: { chatgptAccountId: "acct", snowflakeAccount: "acct" },
        });
      }
      writeFileSync(path.join(home, "models-dev.json"), JSON.stringify({ fetchedAt: Date.now(), api }));
      for (const { vendor, coverage } of routes) {
        const sent: string[] = [];
        const fetch = (async (url: unknown, init?: RequestInit) => {
          // Copilot and GitLab trade the sign-in for a short-lived token before the first request.
          if (/copilot_internal|direct_access/u.test(String(url)))
            return Response.json({ token: "fixture", expires_at: 4_102_444_800, headers: {} });
          sent.push(String(init?.body));
          return new Response("{}", { status: 400 });
        }) as typeof globalThis.fetch;
        const resolved = await resolveConnectBackend({ vendor, store, env, fetch, model: VENDOR_PROFILES[vendor].defaultModel });
        if (!resolved.ok) throw new Error(`${vendor}: ${resolved.reason}`);
        await resolved.provider
          .generate({
            agent: { id: "probe", instructions: "probe", model: resolved.provider.id },
            messages: [{ role: "user", content: "hi" }],
            tools: [{ name: "probe_tool", description: "A tool", inputSchema: { type: "object", properties: {} } }],
            modalities: ["text"],
          } as unknown as ModelRequest)
          .catch(() => undefined); // the fake service answers 400: only the request matters
        expect(sent.some((body) => body.includes("probe_tool")), vendor).toBe(coverage.tools === "yes");
        expect(resolved.provider.supports.includes("image"), vendor).toBe(coverage.images !== "no");
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
