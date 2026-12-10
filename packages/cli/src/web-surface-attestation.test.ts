// The web chat surface's attestation, held to its own claims:
//   1. a constructed server attests all eleven facts, each TRUE of the composition it built;
//   2. the tool inventory the attestation seals is the one the model actually sees (the audit's
//      "declares zero tools while mounting forty-one" trap);
//   3. the parity gate keeps its fail-closed honesty on these records: an undeclared difference
//      FAILS, an unknown is a refusal, and a difference both sides declared is reported, not erased;
//   4. the browser facts are generated from the tools the server mounted, with and without Playwright:
//      every mounted tool is named in the declaration, so none can go missing from it.
//
// `@omega/browser-tools-provider` is mocked so "Playwright present" is a switch, not a property of the host:
// the browser tool definitions are the real ones, and no browser is launched.

import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createCoreAgentToolkit,
  createOmega,
  createSurfaceParityAttestation,
  knownSurfaceFact,
  unknownSurfaceFact,
  EchoModelProvider,
  InMemoryMemoryStore,
  LocalSandbox,
  SANDBOX_DEFAULT_HOME_SECRET_PATHS,
  type OmegaApp,
  type SurfaceParityAttestation
} from "@omega/core";
import { compareSurfaceParityAttestations } from "@omega/agent-harness/agent";
import { createWebChatServer, type WebChatServerHandle } from "./web-command.js";
import {
  attestWebChatSurface,
  webDeclaredDivergences,
  WEB_SURFACE_DESCRIPTOR
} from "./web-surface-attestation.js";

const playwright = vi.hoisted(() => ({ present: false }));

vi.mock("@omega/browser-tools-provider", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@omega/browser-tools-provider")>();
  const unused = async (): Promise<never> => {
    throw new Error("no browser in this test");
  };
  return {
    ...actual,
    chromiumExecutableAvailable: () => playwright.present,
    createOmegaPlaywrightBrowserToolsProvider: () => ({
      open: unused, click: unused, type: unused, snapshot: unused, scroll: unused, pressKey: unused, hover: unused,
      selectOption: unused, waitFor: unused, navigate: unused, consoleMessages: unused, networkRequests: unused,
      close: async () => {}, lockAgentInput: () => {}, unlockAgentInput: () => {}, isAgentInputLocked: () => false
    })
  };
});

beforeEach(() => {
  playwright.present = false;
});

const SHA256 = /^[0-9a-f]{64}$/;

function expectAllFactsKnown(attestation: SurfaceParityAttestation): void {
  for (const [fact, value] of Object.entries(attestation.facts)) {
    expect((value as { known: boolean; reason?: string }).known, `${fact} must be established`).toBe(true);
  }
}

describe("web chat surface attestation (live server)", () => {
  let handle: WebChatServerHandle | undefined;
  afterEach(async () => {
    await handle?.close();
    handle = undefined;
  });

  it("attests all eleven facts TRUE of the composition the server built", async () => {
    handle = await createWebChatServer({ backend: "echo" });
    const attestation = handle.surfaceParity;

    expect(attestation.surface).toEqual(WEB_SURFACE_DESCRIPTOR);
    expect(attestation.source.kind).toBe("execution-composition");
    expect(attestation.source.canonicality).toBe("canonical");
    expect(typeof attestation.source.executionId).toBe("string");
    expectAllFactsKnown(attestation);

    // The facts this surface declares itself.
    expect(attestation.facts.browserOriginPolicy).toEqual({ known: true, value: { kind: "no-browser" } });
    // The constructor canonicalizes the restriction lists (sorted once, so declaration ORDER is
    // never misread as a difference): the values below are the canonical order.
    expect(attestation.facts.sandboxRestrictions).toEqual({
      known: true,
      value: {
        commandDenylist: ["dd", "mkfs", "reboot", "rm", "shutdown", "sudo"],
        // The home credential directories omega chat protects, and confinement `auto` (audit L05-F18).
        forbiddenPaths: [".env", ".git", ".omega", ".ssh", ...SANDBOX_DEFAULT_HOME_SECRET_PATHS.map((entry) => join(homedir(), entry)), "secrets"].sort(),
        inheritEnv: false,
        confineShell: "auto"
      }
    });
    expect(attestation.facts.organPosture).toEqual({ known: true, value: "flagship" });
    expect(attestation.facts.verifier).toEqual({
      known: true,
      value: {
        mode: "model-skeptic",
        isolationUnavailable: "block",
        implementationId: "chat-model-skeptic-verifier"
      }
    });
    expect(attestation.facts.societyMode).toEqual({ known: true, value: "off" });
    expect(attestation.facts.maxTurns).toEqual({ known: true, value: 8 });

    // The facts the sealed composition derives: echo provider, fail-closed approver present,
    // in-memory store, runtime sandbox factory.
    expect(attestation.facts.approvalMode).toEqual({ known: true, value: "require-approval" });
    expect(attestation.facts.memoryMode).toEqual({ known: true, value: "in-memory" });
    expect(attestation.facts.sandboxClass).toEqual({ known: true, value: "runtime-sandbox-factory" });
    expect((attestation.facts.promptHash as { value: string }).value).toMatch(SHA256);
    expect((attestation.facts.toolInventoryHash as { value: string }).value).toMatch(SHA256);

    // The declared divergences ride the record, so the gate can report rather than fail on them.
    expect(attestation.declaredDivergences.map((entry) => entry.axis)).toEqual(
      webDeclaredDivergences([]).map((entry) => entry.axis)
    );
  });

  /** The names `GET /api/tools` reports: the tools this server mounted. */
  async function mountedToolNames(url: string, cookie: string): Promise<string[]> {
    const response = await fetch(`${url}/api/tools`, { headers: { cookie } });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { readonly tools?: readonly { readonly name: string }[] } | readonly { readonly name: string }[];
    const items = Array.isArray(body) ? body : (body as { readonly tools: readonly { readonly name: string }[] }).tools;
    return items.map((item) => item.name);
  }

  const browserRationale = (attestation: SurfaceParityAttestation): string =>
    attestation.declaredDivergences.find((entry) => entry.axis === "browserOriginPolicy")?.rationale ?? "";

  /**
   * Every browser tool the provider package builds, sorted. The dialog, tab and upload tools are built for any provider;
   * one that lacks the method behind a tool answers it with "Not available in this deployment".
   */
  const BROWSER_TOOLS: readonly string[] = [
    "browser_activate_tab",
    "browser_click",
    "browser_console_messages",
    "browser_dom_query",
    "browser_fill_form",
    "browser_handle_dialog",
    "browser_hover",
    "browser_links",
    "browser_list_tabs",
    "browser_navigate",
    "browser_network_requests",
    "browser_open",
    "browser_press_key",
    "browser_read_record",
    "browser_scroll",
    "browser_select",
    "browser_snapshot",
    "browser_table_aggregate",
    "browser_type",
    "browser_upload_file",
    "browser_wait"
  ];

  for (const present of [false, true]) {
    it(`generates the browser facts from the mounted tools, Playwright ${present ? "present" : "absent"}: every mounted tool is declared`, async () => {
      playwright.present = present;
      handle = await createWebChatServer({ backend: "echo" });
      const mounted = await mountedToolNames(handle.url, handle.cookie);
      const browserTools = mounted.filter((name) => name.startsWith("browser_"));
      expect([...browserTools].sort()).toEqual(present ? BROWSER_TOOLS : []);
      expect(handle.surfaceParity.facts.browserOriginPolicy).toEqual({ known: true, value: { kind: present ? "unrestricted" : "no-browser" } });
      const rationale = browserRationale(handle.surfaceParity);
      // A mounted tool the declaration does not name is drift: this is the check that fails.
      const missing = mounted.filter((name) => !new RegExp(`(^|[ (,:])${name}(?=[,;).]|$)`).test(rationale));
      expect(missing, rationale).toEqual([]);
      expect(rationale).toContain(present ? `the web chat mounts ${BROWSER_TOOLS.length} browser tools (${BROWSER_TOOLS.join(", ")}), ` : "the web chat mounts no browser plane");
      for (const name of ["fetch_url", "web_search", "web_fetch", "shell", "terminal_exec"]) {
        expect(rationale.split("the tools that declare no network:")[0], name).toContain(name);
      }
    });
  }

  it("a server built with Playwright and one built without differ on the browser axis and say so", async () => {
    playwright.present = true;
    const withBrowser = await createWebChatServer({ backend: "echo" });
    try {
      playwright.present = false;
      handle = await createWebChatServer({ backend: "echo" });
      expect(browserRationale(withBrowser.surfaceParity)).not.toEqual(browserRationale(handle.surfaceParity));
      const comparison = compareSurfaceParityAttestations(withBrowser.surfaceParity, handle.surfaceParity);
      expect(comparison.parity).toBe(false);
      expect(comparison.divergences.find((entry) => entry.fact === "browserOriginPolicy")).toMatchObject({ declared: true });
      expect(comparison.undeclaredDivergences.map((entry) => entry.fact)).not.toContain("browserOriginPolicy");
    } finally {
      await withBrowser.close();
    }
  });

  it("serves the same attestation at GET /api/surface-parity", async () => {
    handle = await createWebChatServer({ backend: "echo" });
    const response = await fetch(`${handle.url}/api/surface-parity`, { headers: { cookie: handle.cookie } });
    expect(response.status).toBe(200);
    const served = (await response.json()) as SurfaceParityAttestation;
    expect(served).toEqual(handle.surfaceParity);
  });

  it("two identically-built servers compare equal on every fact", async () => {
    const first = await createWebChatServer({ backend: "echo" });
    try {
      const second = await createWebChatServer({ backend: "echo" });
      try {
        const comparison = compareSurfaceParityAttestations(first.surfaceParity, second.surfaceParity);
        expect(comparison.parity).toBe(true);
        expect(comparison.divergences).toEqual([]);
      } finally {
        await second.close();
      }
    } finally {
      await first.close();
    }
  });
});

describe("web chat surface attestation (composition detail)", () => {
  function buildWebLikeApp(): { app: OmegaApp; tools: readonly string[] } {
    const tools = createCoreAgentToolkit({});
    const provider = new EchoModelProvider();
    const app = createOmega({
      providers: [provider],
      tools,
      memory: new InMemoryMemoryStore(),
      sandboxFactory: () => new LocalSandbox({ mode: "local", root: "/tmp/omega-web-attestation-test" }),
      approveTool: async () => ({ approved: true, reason: "test" })
    });
    return { app, tools: app.runtime.tools.list().map((tool) => tool.name) };
  }

  it("seals the inventory the model actually sees, not a zero-tool lie", () => {
    const { app, tools } = buildWebLikeApp();
    const agent = {
      id: "omega-web-chat",
      name: "Omega Web Chat",
      instructions: "test instructions",
      model: "echo",
      tools: [...tools]
    };
    const attested = attestWebChatSurface({
      app,
      agentSpec: agent,
      executionId: "web-chat-server:test",
      provider: app.runtime.providers.get("echo"),
      memory: app.runtime.memory,
      organs: {},
      sandboxRestrictions: {
        commandDenylist: ["rm"],
        forbiddenPaths: [".git"],
        inheritEnv: false,
        confineShell: "off"
      },
      workspaceRoot: "/tmp/omega-web-attestation-test"
    });

    expect(attested.executionComposition).toBeDefined();
    const composition = attested.executionComposition!;
    expect(composition.canonicality).toBe("canonical");
    if (composition.canonicality !== "canonical") return;
    expect(composition.composition.tools.count).toBe(tools.length);
    expect(composition.composition.tools.count).toBeGreaterThan(0);
    // One loop: the sealed runtime revision is the engine this process runs, exactly as the TUI's.
    expect(composition.composition.runtime.engine).toBe("OmegaRuntime");
    expect(composition.composition.runtime.implementationRevision).toMatch(SHA256);
    expect(composition.executionId).toBe("web-chat-server:test");
  });

  it("an agent whose declared tools are not mounted degrades to unknowns, never a fake record", () => {
    const { app } = buildWebLikeApp();
    const attested = attestWebChatSurface({
      app,
      agentSpec: {
        id: "omega-web-chat",
        name: "Omega Web Chat",
        instructions: "test instructions",
        model: "echo",
        tools: ["tool-that-was-never-registered"]
      },
      executionId: "web-chat-server:unmounted",
      provider: app.runtime.providers.get("echo"),
      memory: app.runtime.memory,
      organs: {},
      sandboxRestrictions: {
        commandDenylist: [],
        forbiddenPaths: [],
        inheritEnv: false,
        confineShell: "off"
      },
      workspaceRoot: "/tmp/omega-web-attestation-test"
    });

    expect(attested.executionComposition).toBeUndefined();
    expect(attested.attestation.facts.promptHash.known).toBe(false);
    expect(attested.attestation.facts.toolInventoryHash.known).toBe(false);
    // The declaration-owned facts survive an unsealed composition — they were never derived from it.
    expect(attested.attestation.facts.verifier.known).toBe(true);
    expect(attested.attestation.facts.sandboxRestrictions.known).toBe(true);
  });
});

describe("the gate stays fail-closed on web chat attestations", () => {
  async function attestation(): Promise<SurfaceParityAttestation> {
    const server = await createWebChatServer({ backend: "echo" });
    const parity = server.surfaceParity;
    await server.close();
    return parity;
  }

  function mutated(
    base: SurfaceParityAttestation,
    facts: Partial<SurfaceParityAttestation["facts"]>
  ): SurfaceParityAttestation {
    return createSurfaceParityAttestation({
      surface: base.surface,
      facts: { ...base.facts, ...facts },
      source: base.source,
      declaredDivergences: base.declaredDivergences
    });
  }

  it("an undeclared difference FAILS (drift is not washed away)", async () => {
    const base = await attestation();
    const drifted = mutated(base, { maxTurns: knownSurfaceFact(24) });
    const comparison = compareSurfaceParityAttestations(base, drifted);
    expect(comparison.parity).toBe(false);
    expect(comparison.undeclaredDivergences.map((entry) => entry.fact)).toEqual(["maxTurns"]);
  });

  it("an unknown fact is a refusal, not a tie", async () => {
    const base = await attestation();
    const unestablished = mutated(base, {
      sandboxRestrictions: unknownSurfaceFact("test-induced unknown")
    });
    const comparison = compareSurfaceParityAttestations(base, unestablished);
    // Parity is REFUSED on an unestablished fact — an unknown can never support a parity claim.
    expect(comparison.parity).toBe(false);
    expect(comparison.divergences[0]).toMatchObject({
      fact: "sandboxRestrictions",
      reason: "unknown_right"
    });

    // And where the axis is not declared on BOTH sides, the same unknown is drift too.
    const undeclared = createSurfaceParityAttestation({
      surface: unestablished.surface,
      facts: unestablished.facts,
      source: unestablished.source
    });
    const strict = compareSurfaceParityAttestations(base, undeclared);
    expect(strict.undeclaredDivergences).toHaveLength(1);
    expect(strict.undeclaredDivergences[0]).toMatchObject({
      fact: "sandboxRestrictions",
      reason: "unknown_right"
    });
  });

  it("a difference BOTH sides declared is reported, not erased and not fatal-classed", async () => {
    const base = await attestation();
    const managedLike = mutated(base, {
      sandboxRestrictions: knownSurfaceFact({
        commandDenylist: [],
        forbiddenPaths: [],
        inheritEnv: false,
        confineShell: "off"
      })
    });
    const comparison = compareSurfaceParityAttestations(base, managedLike);
    // Still a divergence — declaring never makes two surfaces interchangeable.
    expect(comparison.parity).toBe(false);
    expect(comparison.divergences).toHaveLength(1);
    expect(comparison.divergences[0]).toMatchObject({ fact: "sandboxRestrictions", declared: true });
    // ...but it is NOT drift: the undeclared list a regression gate would wire to is empty.
    expect(comparison.undeclaredDivergences).toEqual([]);
    expect(comparison.divergences[0]?.declaredRationale?.left).toContain("rm");
  });
});
