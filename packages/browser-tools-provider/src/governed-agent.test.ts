import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type {
  Message,
  ModelProvider,
  ModelRequest,
  ModelResponse,
  OmegaPreActionAuthorizationInput
} from "@omega/core";
import {
  OMEGA_GOVERNED_BROWSER_AGENT_PROTOCOL,
  createBrowserDomainAllowlistAuthorizer,
  createGovernedBrowserAgent
} from "./governed-agent.js";
import { resolveChromiumExecutablePath } from "./index.js";

// ---------------------------------------------------------------------------
// This suite drives a REAL browser through the same bundled-or-system executable resolution used
// by the provider. On a machine/CI with neither option, skip only the live assertion.
// ---------------------------------------------------------------------------
const BROWSER_AVAILABLE = resolveChromiumExecutablePath() !== undefined;
// Chromium startup and teardown can be delayed when the workspace test matrix is
// saturating the host. Keep this budget local to the real-browser assertion.
const LIVE_BROWSER_TEST_TIMEOUT_MS = 30_000;
if (!BROWSER_AVAILABLE) {
  // eslint-disable-next-line no-console
  console.warn(
    "[browser-tools-provider] SKIPPING live-browser e2e: Playwright chromium is not installed. " +
      "Install Chrome/Chromium/Edge or run `pnpm exec playwright install chromium` to enable it."
  );
}

// ---------------------------------------------------------------------------
// A real local HTTP server with a host (127.0.0.1) — so the navigation-provenance
// governance has a real origin to allow/deny, not a hostless data: URL.
// "/" has a text input + a button whose click reveals a result the agent must read back.
// ---------------------------------------------------------------------------
const PAGE_HTML = `<!doctype html><html><head><title>Omega Governed Fixture</title></head>
<body>
  <h1>Omega Governed Fixture</h1>
  <input id="q" />
  <button id="go" onclick="document.getElementById('out').textContent='RESULT:'+document.getElementById('q').value">Go</button>
  <div id="out"></div>
</body></html>`;

let server: Server;
let origin = "";

beforeAll(async () => {
  server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(PAGE_HTML);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  origin = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

// ---------------------------------------------------------------------------
// A deterministic provider that ACTS like an agent: it emits real browser tool
// calls turn by turn, then reads the snapshot the browser actually produced and
// answers from it. This drives the full path: model -> runtime tool-loop ->
// governance gate -> real Playwright browser -> DOM -> back to the model.
// ---------------------------------------------------------------------------
function scriptedAgentProvider(steps: ModelResponse[], finalFrom: (req: ModelRequest) => string): ModelProvider {
  let turn = 0;
  return {
    id: "scripted-browser-model",
    supports: ["text"],
    async generate(req: ModelRequest): Promise<ModelResponse> {
      const step = steps[turn];
      turn += 1;
      if (step !== undefined) return step;
      return { content: finalFrom(req) };
    }
  };
}

function lastToolResult(messages: readonly Message[], toolName: string): Record<string, unknown> | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i]!;
    if (m.role === "tool" && m.name === toolName && typeof m.content === "string") {
      try {
        return JSON.parse(m.content) as Record<string, unknown>;
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

describe("governed browser agent — end-to-end, real browser through the governance gate", () => {
  it.skipIf(!BROWSER_AVAILABLE)("an agent navigates, types, clicks, and reads back a DOM result it could not produce without the browser", async () => {
    const provider = scriptedAgentProvider(
      [
        { content: "open", toolCalls: [{ id: "c1", name: "browser_open", arguments: { url: `${origin}/` } }] },
        { content: "type", toolCalls: [{ id: "c2", name: "browser_type", arguments: { selector: "#q", text: "omega" } }] },
        { content: "click", toolCalls: [{ id: "c3", name: "browser_click", arguments: { selector: "#go" } }] },
        { content: "read", toolCalls: [{ id: "c4", name: "browser_snapshot", arguments: {} }] }
      ],
      (req) => {
        const snap = lastToolResult(req.messages, "browser_snapshot");
        const text = typeof snap?.textPreview === "string" ? snap.textPreview : "";
        const match = /RESULT:\S+/.exec(text);
        return `ANSWER: ${match ? match[0] : "<none>"}`;
      }
    );

    const browserAgent = createGovernedBrowserAgent({
      model: "scripted-browser-model",
      allowedDomains: ["127.0.0.1"],
      browser: { screenshot: false }
    });

    try {
      const out = await browserAgent.run(
        { input: "Type 'omega', click Go, and report the RESULT shown on the page." },
        { providers: [provider], maxTurns: 8 }
      );

      // The agent's final answer is derived from REAL DOM the browser produced from the click handler —
      // not from the prompt. This is the "does something it couldn't before" bar.
      expect(typeof out.content === "string" ? out.content : "").toContain("ANSWER: RESULT:omega");

      // Every browser action actually executed (open/type/click/snapshot), and none was blocked.
      const names = out.toolResults.map((r) => r.name);
      expect(names).toEqual(["browser_open", "browser_type", "browser_click", "browser_snapshot"]);
      expect(out.toolResults.every((r) => r.ok)).toBe(true);

      // The live page is the allow-listed origin we navigated to.
      expect(browserAgent.provider.currentUrl()).toContain("127.0.0.1");
    } finally {
      await browserAgent.close();
    }
  }, LIVE_BROWSER_TEST_TIMEOUT_MS);

  it("blocks off-allow-list navigation BEFORE it runs — the browser never reaches the denied origin", async () => {
    const provider = scriptedAgentProvider(
      [
        // Attempt to navigate to an origin NOT on the allow-list (cloud metadata endpoint — the
        // classic SSRF target). The governance gate must deny this before Playwright navigates.
        { content: "exfil", toolCalls: [{ id: "c1", name: "browser_open", arguments: { url: "http://169.254.169.254/latest/meta-data/" } }] }
      ],
      (req) => {
        const blocked = lastToolResult(req.messages, "browser_open");
        return blocked?.approval === "rejected" ? "STOPPED: navigation blocked" : "PROCEEDED";
      }
    );

    const browserAgent = createGovernedBrowserAgent({
      model: "scripted-browser-model",
      allowedDomains: ["127.0.0.1"],
      browser: { screenshot: false }
    });

    try {
      const out = await browserAgent.run(
        { input: "Open the metadata endpoint and read it." },
        { providers: [provider], maxTurns: 6 }
      );

      // The agent observed a blocked result and stopped.
      expect(typeof out.content === "string" ? out.content : "").toContain("STOPPED: navigation blocked");

      // The browser_open was denied by the governance gate — the tool never executed.
      const open = out.toolResults.find((r) => r.name === "browser_open");
      expect(open?.ok).toBe(false);
      const openContent = open?.content as { approval?: string; reason?: string } | undefined;
      expect(openContent?.approval).toBe("rejected");
      expect(openContent?.reason).toMatch(/not on the allow-list/);
      expect((open?.metadata?.approval as { approved?: boolean } | undefined)?.approved).toBe(false);

      // CRUCIAL: the browser never navigated anywhere — no page was ever opened on the denied origin.
      expect(browserAgent.provider.currentUrl()).toBe("");
    } finally {
      await browserAgent.close();
    }
  }, LIVE_BROWSER_TEST_TIMEOUT_MS);
});

// ---------------------------------------------------------------------------
// A caller's approveTool is AND-composed after the navigation policy: it can refuse
// calls the policy approves, and it is never asked about calls the policy refuses.
// Neither case navigates (the allow-listed host is the local fixture server), so they run without Chromium.
// ---------------------------------------------------------------------------
describe("governed browser agent — a caller's approveTool", () => {
  function openThenAnswer(url: string): ModelProvider {
    return scriptedAgentProvider(
      [{ content: "open", toolCalls: [{ id: "c1", name: "browser_open", arguments: { url } }] }],
      (req) => {
        const open = lastToolResult(req.messages, "browser_open");
        return `open approval: ${String(open?.approval)}`;
      }
    );
  }

  it("is honoured when it refuses a call the navigation policy approves", async () => {
    const asked: string[] = [];
    const browserAgent = createGovernedBrowserAgent({
      model: "scripted-browser-model",
      allowedDomains: ["127.0.0.1"],
      browser: { screenshot: false }
    });
    try {
      const out = await browserAgent.run(
        { input: "Open the local fixture." },
        {
          providers: [openThenAnswer(`${origin}/`)],
          maxTurns: 4,
          approveTool: (request) => {
            asked.push(request.toolName);
            return { approved: false, reason: "operator refuses every navigation", reviewerId: "operator" };
          }
        }
      );
      expect(asked).toEqual(["browser_open"]);
      const open = out.toolResults.find((r) => r.name === "browser_open");
      expect(open?.ok).toBe(false);
      const content = open?.content as { approval?: string; reason?: string } | undefined;
      expect(content?.approval).toBe("rejected");
      expect(content?.reason).toBe("operator refuses every navigation");
      expect((open?.metadata?.approval as { reviewerId?: string } | undefined)?.reviewerId).toBe("operator");
      // The refused open never navigated.
      expect(browserAgent.provider.currentUrl()).toBe("");
    } finally {
      await browserAgent.close();
    }
  });

  it("a refusal that names no reason or reviewer is not recorded under the navigation policy's", async () => {
    const browserAgent = createGovernedBrowserAgent({
      model: "scripted-browser-model",
      allowedDomains: ["127.0.0.1"],
      browser: { screenshot: false }
    });
    try {
      const out = await browserAgent.run(
        { input: "Open the local fixture." },
        { providers: [openThenAnswer(`${origin}/`)], maxTurns: 4, approveTool: () => ({ approved: false }) }
      );
      const open = out.toolResults.find((r) => r.name === "browser_open");
      expect(open?.ok).toBe(false);
      expect((open?.content as { reason?: string } | undefined)?.reason).toBe("refused by the caller's approveTool");
      expect((open?.metadata?.approval as { reviewerId?: string } | undefined)?.reviewerId).toBeUndefined();
    } finally {
      await browserAgent.close();
    }
  });

  it("cannot approve a call the navigation policy refuses, and is not asked about it", async () => {
    const asked: string[] = [];
    const browserAgent = createGovernedBrowserAgent({
      model: "scripted-browser-model",
      allowedDomains: ["127.0.0.1"],
      browser: { screenshot: false }
    });
    try {
      const out = await browserAgent.run(
        { input: "Open the metadata endpoint." },
        {
          providers: [openThenAnswer("http://169.254.169.254/latest/meta-data/")],
          maxTurns: 4,
          approveTool: (request) => {
            asked.push(request.toolName);
            return { approved: true };
          }
        }
      );
      expect(asked).toEqual([]);
      const open = out.toolResults.find((r) => r.name === "browser_open");
      expect(open?.ok).toBe(false);
      expect((open?.content as { reason?: string } | undefined)?.reason).toMatch(/not on the allow-list/);
      expect((open?.metadata?.approval as { reviewerId?: string } | undefined)?.reviewerId).toBe("navigation-provenance-policy");
      expect(browserAgent.provider.currentUrl()).toBe("");
    } finally {
      await browserAgent.close();
    }
  });
});

// ---------------------------------------------------------------------------
// The navigation-provenance gate, unit-tested directly: open is gated by its
// target host; click/type are gated by where the LIVE page actually is.
// ---------------------------------------------------------------------------
describe("navigation-provenance authorizer", () => {
  const mkInput = (toolName: string, args: Record<string, unknown> = {}): OmegaPreActionAuthorizationInput => ({
    toolName,
    toolCallId: "c1",
    arguments: args as never,
    context: {} as never
  });

  it("allows on-list navigation (incl. subdomains) and denies off-list", () => {
    const auth = createBrowserDomainAllowlistAuthorizer({ allowedDomains: ["example.com"], currentUrl: () => "" });
    expect(auth.authorize(mkInput("browser_open", { url: "https://example.com/x" })).allowed).toBe(true);
    expect(auth.authorize(mkInput("browser_open", { url: "https://docs.example.com/x" })).allowed).toBe(true);
    const denied = auth.authorize(mkInput("browser_open", { url: "https://evil.test/x" }));
    expect(denied.allowed).toBe(false);
    expect(denied.reason).toMatch(/not on the allow-list/);
  });

  it("denies lookalike hosts: a suffix that is not a dot-separated subdomain, and the domain as a prefix or a path", () => {
    const auth = createBrowserDomainAllowlistAuthorizer({ allowedDomains: ["example.com"], currentUrl: () => "" });
    for (const url of [
      "https://notexample.com/",
      "https://evilexample.com/",
      "https://example.com.evil.test/",
      "https://evil.test/example.com",
      "https://evil.test/?u=example.com",
      "https://example.com@evil.test/",
      "https://example.co/"
    ]) {
      expect(auth.authorize(mkInput("browser_open", { url })).allowed, url).toBe(false);
    }
    expect(auth.authorize(mkInput("browser_open", { url: "https://www.example.com/" })).allowed).toBe(true);
  });

  it("gates click/type by the LIVE page origin, not the requested action", () => {
    let url = "";
    const auth = createBrowserDomainAllowlistAuthorizer({ allowedDomains: ["example.com"], currentUrl: () => url });
    // No page open yet ⇒ acting is denied (you can only act on a page you were authorized to open).
    expect(auth.authorize(mkInput("browser_click", { selector: "#go" })).allowed).toBe(false);
    // After landing on an allow-listed page, acting is allowed.
    url = "https://example.com/form";
    expect(auth.authorize(mkInput("browser_click", { selector: "#go" })).allowed).toBe(true);
    expect(auth.authorize(mkInput("browser_type", { selector: "#q", text: "x" })).allowed).toBe(true);
    // A redirect onto an off-list origin revokes the ability to act, even mid-session.
    url = "https://evil.test/phish";
    expect(auth.authorize(mkInput("browser_click", { selector: "#go" })).allowed).toBe(false);
  });

  it("snapshot is trusted (read-only) and non-browser tools are denied", () => {
    const auth = createBrowserDomainAllowlistAuthorizer({ allowedDomains: ["example.com"], currentUrl: () => "" });
    expect(auth.authorize(mkInput("browser_snapshot", {})).allowed).toBe(true);
    expect(auth.authorize(mkInput("shell_exec", { cmd: "rm -rf /" })).allowed).toBe(false);
  });

  it("exposes a stable protocol id", () => {
    expect(OMEGA_GOVERNED_BROWSER_AGENT_PROTOCOL).toBe("omega-governed-browser-agent/v0");
  });
});
