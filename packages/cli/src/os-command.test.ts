// Omega Agent Harness OS - Phase 8F `omega os ...` CLI verification.
//
// Fast, network-free coverage: every --help path returns 0 WITHOUT touching fetch or the daemon (the
// H1 lesson: a --help must never connect or hang); argument validation fails closed with a non-zero
// exit and no request; one mocked-HTTP round-trip per verb family asserts the exact method/path/
// headers/body; the typed error mapping (401/404/409/503) renders a clear message + non-zero exit; and
// `serve` boots through an injected starter (no real port bound).

import { describe, expect, it } from "vitest";
import { osCommand, type OsCommandIo } from "./os-command.js";

const ESC = "\u001b";
const BEL = "\u0007";
const C1_CSI = "\u009b";
const C1_ST = "\u009c";
const C1_OSC = "\u009d";
const BIDI_OVERRIDE = "\u202e";
const LINE_SEPARATOR = "\u2028";
const PARAGRAPH_SEPARATOR = "\u2029";
const UNSAFE_TERMINAL_CHAR = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/u;

interface CapturedRequest {
  readonly url: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body?: unknown;
}

interface Harness {
  readonly io: OsCommandIo;
  readonly requests: CapturedRequest[];
  out(): string;
  err(): string;
}

/** Build an IO harness whose fetch returns a fixed status + JSON payload and records each request. */
function harness(response: { status?: number; payload?: unknown } = {}, env: Record<string, string> = {}): Harness {
  const requests: CapturedRequest[] = [];
  let outText = "";
  let errText = "";
  const io: OsCommandIo = {
    stdout: { write: (chunk: string | Uint8Array) => ((outText += chunk.toString()), true) },
    stderr: { write: (chunk: string | Uint8Array) => ((errText += chunk.toString()), true) },
    env,
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(init?.headers ?? {})) headers[k.toLowerCase()] = String(v);
      requests.push({
        url: String(input),
        method: init?.method ?? "GET",
        headers,
        ...(init?.body !== undefined ? { body: JSON.parse(String(init.body)) as unknown } : {})
      });
      return new Response(JSON.stringify(response.payload ?? {}), {
        status: response.status ?? 200,
        headers: { "content-type": "application/json" }
      });
    }) as typeof fetch
  };
  return { io, requests, out: () => outText, err: () => errText };
}

describe("omega os — help paths (fast, no connection)", () => {
  const helpArgs: readonly (readonly string[])[] = [
    [],
    ["--help"],
    ["help"],
    ["status", "--help"],
    ["processes", "--help"],
    ["processes"],
    ["promotions", "--help"],
    ["promotions"],
    ["connectors", "--help"],
    ["connectors"],
    ["channels", "--help"],
    ["channels"]
  ];
  for (const args of helpArgs) {
    it(`\`omega os ${args.join(" ")}\` prints usage and never connects`, async () => {
      const h = harness();
      const code = await osCommand(args, h.io);
      // Bare command groups (no verb, no --help) are usage errors; root/status/serve help exits zero.
      const expectedZero = args.length === 0 || args.includes("--help") || args[0] === "help";
      expect(code).toBe(expectedZero ? 0 : 1);
      expect(h.requests).toHaveLength(0); // NEVER a network call on a help/usage path
      expect(h.out() + h.err()).toMatch(/Usage|omega os/);
    });
  }

  it("reports local daemon startup as unavailable without connecting", async () => {
    const h = harness();
    expect(await osCommand(["serve"], h.io)).toBe(1);
    expect(h.err()).toContain("not included in the public CLI");
    expect(h.requests).toHaveLength(0);
  });

  it("advertises the complete managed connector and channel admin grammar", async () => {
    const root = harness();
    expect(await osCommand(["--help"], root.io)).toBe(0);
    expect(root.out()).toContain("omega os connectors <list|show|tools|connect|test|disconnect|oauth|api-key>");
    expect(root.out()).toContain("omega os channels <list|events|event|subscriptions");

    const connectors = harness();
    expect(await osCommand(["connectors", "--help"], connectors.io)).toBe(0);
    expect(connectors.out()).toContain("omega os connectors show <id>");
    expect(connectors.out()).toContain("omega os connectors tools <id>");
    expect(connectors.out()).toContain("omega os connectors connect <id> --agent <agent>");
    expect(connectors.out()).toContain("omega os connectors disconnect <id> --agent <agent> --confirm");
    expect(connectors.out()).toContain("omega os connectors oauth <status|start|remount|disconnect>");
    expect(connectors.out()).toContain("omega os connectors api-key <status|connect|rotate|remount|disconnect>");
    expect(connectors.out()).not.toContain("omega os connectors build");

    const channels = harness();
    expect(await osCommand(["channels", "--help"], channels.io)).toBe(0);
    expect(channels.out()).toContain("omega os channels events <channel>");
    expect(channels.out()).toContain("omega os channels subscribe <channel> --url <https-url>");
    expect(channels.out()).toContain("omega os channels disable <channel> <subscription> --confirm");
    expect(root.requests).toHaveLength(0);
    expect(connectors.requests).toHaveLength(0);
    expect(channels.requests).toHaveLength(0);
  });
});

describe("omega os — argument validation (fails closed, no request)", () => {
  it("rejects an unknown subcommand", async () => {
    const h = harness();
    expect(await osCommand(["frobnicate"], h.io)).toBe(1);
    expect(h.err()).toContain("Unknown os subcommand: frobnicate");
    expect(h.requests).toHaveLength(0);
  });

  it("requires an id for `processes inspect`", async () => {
    const h = harness();
    expect(await osCommand(["processes", "inspect"], h.io)).toBe(1);
    expect(h.err()).toContain("Usage: omega os processes inspect <id>");
    expect(h.requests).toHaveLength(0);
  });

  it("requires --reason for `promotions rollback`", async () => {
    const h = harness();
    expect(await osCommand(["promotions", "rollback", "prom-1"], h.io)).toBe(1);
    expect(h.err()).toContain("--reason");
    expect(h.requests).toHaveLength(0);
  });

  for (const verb of ["show", "tools"] as const) {
    it(`requires an id for \`connectors ${verb}\``, async () => {
      const h = harness();
      expect(await osCommand(["connectors", verb], h.io)).toBe(1);
      expect(h.err()).toContain(`omega os connectors ${verb} <id>`);
      expect(h.requests).toHaveLength(0);
    });
  }

  it("rejects an empty connector id before making a request", async () => {
    const h = harness();
    expect(await osCommand(["connectors", "show", ""], h.io)).toBe(1);
    expect(h.err()).toContain("omega os connectors show <id>");
    expect(h.requests).toHaveLength(0);
  });

  for (const limit of [undefined, "0", "201", "1.5"] as const) {
    it(`rejects an invalid managed inventory limit: ${String(limit)}`, async () => {
      const h = harness();
      const args = limit === undefined
        ? ["channels", "list", "--limit"]
        : ["channels", "list", "--limit", limit];
      expect(await osCommand(args, h.io)).toBe(1);
      expect(h.err()).toContain("--limit");
      expect(h.requests).toHaveLength(0);
    });
  }

  it("requires explicit connector agents and destructive confirmations", async () => {
    const h = harness();
    expect(await osCommand(["connectors", "connect", "github"], h.io)).toBe(1);
    expect(await osCommand(["connectors", "disconnect", "github", "--agent", "researcher"], h.io)).toBe(1);
    expect(await osCommand(["connectors", "oauth", "disconnect", "github", "--agent", "researcher"], h.io)).toBe(1);
    expect(await osCommand(["connectors", "api-key", "disconnect", "stripe", "--agent", "researcher"], h.io)).toBe(1);
    expect(h.err()).toContain("--agent <agent>");
    expect(h.err()).toContain("--confirm");
    expect(h.requests).toHaveLength(0);
  });

  it("requires confirmation for ambiguous channel mutations", async () => {
    const h = harness();
    expect(await osCommand(["channels", "emit", "alerts", "evt-1"], h.io)).toBe(1);
    expect(await osCommand(["channels", "redrive", "alerts", "evt-1", "del-1"], h.io)).toBe(1);
    expect(await osCommand(["channels", "disable", "alerts", "sub-1"], h.io)).toBe(1);
    expect(h.err()).toContain("--confirm");
    expect(h.requests).toHaveLength(0);
  });

  it("rejects request-supplied account authority before any managed request", async () => {
    const h = harness();
    expect(await osCommand(["connectors", "oauth", "status", "github", "--accountId", "acct-foreign"], h.io)).toBe(1);
    expect(await osCommand(["channels", "events", "alerts", "--org-id", "org-foreign"], h.io)).toBe(1);
    expect(h.err()).toContain("authority is derived from authentication");
    expect(h.requests).toHaveLength(0);
  });
});

describe("omega os — one mocked round-trip per verb family", () => {
  const BASE = "http://os.test";

  it("status GETs /os/status and renders the wired plane table", async () => {
    const h = harness({ payload: { planes: [{ plane: "processes", registered: true }, { plane: "society", registered: false }], registeredCount: 1, totalPlanes: 2 } });
    const code = await osCommand(["status", "--url", BASE], h.io);
    expect(code).toBe(0);
    expect(h.requests[0]).toMatchObject({ url: "http://os.test/os/status", method: "GET" });
    expect(h.out()).toContain("1/2 planes wired");
    expect(h.out()).toContain("[wired] processes");
    expect(h.out()).toContain("[  -  ] society");
  });

  it("processes list forwards filters as query params", async () => {
    const h = harness({ payload: { items: [{ id: "p1", status: "running", kind: "agent" }], total: 1, offset: 0, limit: 100 } });
    const code = await osCommand(["processes", "list", "--url", BASE, "--status", "running", "--kind", "agent", "--stale", "--limit", "10"], h.io);
    expect(code).toBe(0);
    const requested = new URL(h.requests[0]!.url);
    expect(requested.pathname).toBe("/os/processes");
    expect(requested.searchParams.get("status")).toBe("running");
    expect(requested.searchParams.get("kind")).toBe("agent");
    expect(requested.searchParams.get("stale")).toBe("true");
    expect(requested.searchParams.get("limit")).toBe("10");
    expect(h.out()).toContain("Processes: 1");
  });

  it("processes inspect GETs the per-id route", async () => {
    const h = harness({ payload: { id: "p1", status: "paused", kind: "agent", parentProcessId: "p0", eventCount: 3 } });
    expect(await osCommand(["processes", "inspect", "p1", "--url", BASE], h.io)).toBe(0);
    expect(h.requests[0]).toMatchObject({ url: "http://os.test/os/processes/p1", method: "GET" });
    expect(h.out()).toContain("Process p1 (paused)");
    expect(h.out()).toContain("parent: p0");
  });

  it("processes events GETs the cursor route and passes --since/--limit", async () => {
    const h = harness({ payload: { id: "p1", items: [{ seq: 0, type: "spawned" }, { seq: 1, type: "started" }], nextSince: 1, done: true } });
    expect(await osCommand(["processes", "events", "p1", "--url", BASE, "--since", "0", "--limit", "5"], h.io)).toBe(0);
    const requested = new URL(h.requests[0]!.url);
    expect(requested.pathname).toBe("/os/processes/p1/events");
    expect(requested.searchParams.get("since")).toBe("0");
    expect(requested.searchParams.get("limit")).toBe("5");
    expect(h.out()).toContain("Events: 2");
    expect(h.out()).toContain("#1  started");
  });

  it("processes pause POSTs the verb with a reason/actor body", async () => {
    const h = harness({ payload: { id: "p1", verb: "pause", status: "paused", eventCount: 4 } });
    expect(await osCommand(["processes", "pause", "p1", "--url", BASE, "--reason", "operator hold", "--actor", "nick"], h.io)).toBe(0);
    expect(h.requests[0]).toMatchObject({
      url: "http://os.test/os/processes/p1/pause",
      method: "POST",
      body: { reason: "operator hold", actor: "nick" }
    });
    expect(h.out()).toContain("pause p1 -> status paused");
  });

  it("processes retry reports the NEW successor process", async () => {
    const h = harness({ payload: { id: "p2", verb: "retry", status: "running", retryOf: "p1", retryCount: 1 } });
    expect(await osCommand(["processes", "retry", "p1", "--url", BASE], h.io)).toBe(0);
    expect(h.requests[0]).toMatchObject({ url: "http://os.test/os/processes/p1/retry", method: "POST" });
    expect(h.out()).toContain("Retried -> new process p2 (from p1)");
  });

  it("promotions list GETs the ledger", async () => {
    const h = harness({ payload: { items: [{ id: "prom-1", decision: "promote" }], total: 1, offset: 0, limit: 50 } });
    expect(await osCommand(["promotions", "list", "--url", BASE], h.io)).toBe(0);
    expect(h.requests[0]).toMatchObject({ url: "http://os.test/os/promotions", method: "GET" });
    expect(h.out()).toContain("Promotions: 1");
  });

  it("promotions verify GETs the chain-verify route", async () => {
    const h = harness({ payload: { valid: false, reason: "hash mismatch", brokenAtSeq: 4 } });
    expect(await osCommand(["promotions", "verify", "--url", BASE], h.io)).toBe(0);
    expect(h.requests[0]).toMatchObject({ url: "http://os.test/os/promotions/verify", method: "GET" });
    expect(h.out()).toContain("INVALID");
    expect(h.out()).toContain("hash mismatch");
  });

  it("promotions rollback POSTs reason + actor", async () => {
    const h = harness({ payload: { ok: true } });
    expect(await osCommand(["promotions", "rollback", "prom-1", "--url", BASE, "--reason", "bad promote", "--actor", "nick"], h.io)).toBe(0);
    expect(h.requests[0]).toMatchObject({
      url: "http://os.test/os/promotions/prom-1/rollback",
      method: "POST",
      body: { reason: "bad promote", actor: "nick" }
    });
    expect(h.out()).toContain("Rolled back promotion prom-1");
  });

  it("connectors list GETs the exact collection route and bounds human rows", async () => {
    const h = harness({ payload: {
      schemaVersion: "omega-os-connectors/v1",
      generatedAt: "2026-07-11T00:00:00.000Z",
      connectors: [
        { id: "github", name: "GitHub", status: "connected", origin: "catalog", auth: "oauth", toolCount: 8 },
        { id: "slack", name: "Slack", status: "available", origin: "catalog", auth: "oauth", toolCount: 4 },
        { id: "stripe", name: "Stripe", status: "available", origin: "catalog", auth: "api_key", toolCount: 3 }
      ]
    } });
    expect(await osCommand(["connectors", "list", "--url", BASE, "--limit", "2"], h.io)).toBe(0);
    expect(h.requests).toEqual([expect.objectContaining({ url: "http://os.test/os/connectors", method: "GET" })]);
    expect(h.out()).toContain("Connectors @ http://os.test: 2 of 3");
    expect(h.out()).toContain("github");
    expect(h.out()).toContain("slack");
    expect(h.out()).not.toContain("stripe");
  });

  it("connectors show encodes one id path segment exactly once and omits secret-shaped fields", async () => {
    const id = "github/team %2F?#";
    const h = harness({ payload: {
      id,
      name: "GitHub team",
      description: "Managed source control",
      status: "connected",
      origin: "catalog",
      auth: "oauth",
      toolCount: 2,
      apiKey: "must-not-print-api-key",
      connection: { token: "must-not-print-token" },
      bindings: [{ agent: "release-agent", boundTools: ["github.issue", "github.pr"] }],
      tools: [{ name: "github.issue", description: "Read issues", risk: "low" }]
    } });
    expect(await osCommand(["connectors", "show", id, "--url", BASE], h.io)).toBe(0);
    expect(h.requests[0]).toMatchObject({
      url: "http://os.test/os/connectors/github%2Fteam%20%252F%3F%23",
      method: "GET"
    });
    expect(h.out()).toContain(`Connector ${id} @ http://os.test`);
    expect(h.out()).toContain("release-agent");
    expect(h.out()).not.toContain("must-not-print-api-key");
    expect(h.out()).not.toContain("must-not-print-token");
  });

  it("connectors tools encodes the id and bounds tool rows", async () => {
    const h = harness({ payload: {
      id: "acme/tools",
      tools: [
        { name: "acme.read", description: "Read records", risk: "low" },
        { name: "acme.write", description: "Write records", risk: "high" }
      ]
    } });
    expect(await osCommand(["connectors", "tools", "acme/tools", "--url", BASE, "--limit", "1"], h.io)).toBe(0);
    expect(h.requests[0]).toMatchObject({ url: "http://os.test/os/connectors/acme%2Ftools/tools", method: "GET" });
    expect(h.out()).toContain("Connector tools acme/tools @ http://os.test: 1 of 2");
    expect(h.out()).toContain("acme.read");
    expect(h.out()).not.toContain("acme.write");
  });

  it("channels list GETs the exact inventory route and renders scoped health", async () => {
    const h = harness({ payload: {
      schemaVersion: "os-channels/v1",
      generatedAt: "2026-07-11T00:00:00.000Z",
      total: 2,
      channels: [
        {
          scope: { kind: "tenant", accountId: "acct-1", orgId: "org-1" },
          channelId: "managed-runs",
          events: 7,
          subscriptions: { total: 2, active: 1, disabled: 1 },
          deliveries: { total: 6, pending: 1, delivered: 4, deadLetter: 1 },
          declarations: { total: 3, activeAgents: 2, deployedAgents: 1 }
        },
        {
          scope: { kind: "tenant", accountId: "acct-1" },
          channelId: "alerts",
          events: 0,
          subscriptions: { total: 0, active: 0, disabled: 0 },
          deliveries: { total: 0, pending: 0, delivered: 0, deadLetter: 0 }
        }
      ]
    } });
    expect(await osCommand(["channels", "list", "--url", BASE, "--limit", "1"], h.io)).toBe(0);
    expect(h.requests).toEqual([expect.objectContaining({ url: "http://os.test/os/channels", method: "GET" })]);
    expect(h.out()).toContain("Channels @ http://os.test: 1 of 2");
    expect(h.out()).toContain("managed-runs");
    expect(h.out()).toContain("dead-letter=1");
    expect(h.out()).not.toContain("alerts");
  });

  it("strips title/CSI/C1 and newline injection from connector rows", async () => {
    const h = harness({ payload: {
      connectors: [{
        id: `git${ESC}]0;OSC_TITLE_INJECTION${BEL}hub\ncontinued-id`,
        name: `Git${ESC}[2JHub${BIDI_OVERRIDE}`,
        status: `con${C1_CSI}31mnected`,
        origin: `cat${C1_OSC}0;C1_OSC_INJECTION${C1_ST}a${BEL}log`
      }]
    } });

    expect(await osCommand(["connectors", "list", "--url", BASE], h.io)).toBe(0);

    expect(h.out()).toContain("github continued-id  GitHub  connected  catalog");
    expect(h.out()).not.toContain("OSC_TITLE_INJECTION");
    expect(h.out()).not.toContain("C1_OSC_INJECTION");
    expect(h.out()).not.toMatch(UNSAFE_TERMINAL_CHAR);
    expect(h.out().trimEnd().split("\n")).toHaveLength(2);
  });

  it("strips clipboard/CSI/BEL and newline injection from connector tool rows", async () => {
    const h = harness({ payload: {
      id: "acme",
      tools: [{
        name: `acme.${ESC}]52;c;OSC_CLIPBOARD_INJECTION${BEL}read`,
        description: `Read records\nwithout forging a row${BEL}`,
        risk: `l${ESC}[2Jow`
      }]
    } });

    expect(await osCommand(["connectors", "tools", "acme", "--url", BASE], h.io)).toBe(0);

    expect(h.out()).toContain("acme.read  risk=low  Read records without forging a row");
    expect(h.out()).not.toContain("OSC_CLIPBOARD_INJECTION");
    expect(h.out()).not.toMatch(UNSAFE_TERMINAL_CHAR);
    expect(h.out().trimEnd().split("\n")).toHaveLength(2);
  });

  it("strips title/clipboard/BEL and newline injection from channel rows and scopes", async () => {
    const h = harness({ payload: {
      channels: [{
        channelId: `managed${ESC}]0;CHANNEL_TITLE_INJECTION${BEL}-runs\ncontinued-channel`,
        scope: {
          kind: "tenant",
          accountId: `acct${ESC}]52;c;CHANNEL_CLIPBOARD_INJECTION${BEL}-1${BIDI_OVERRIDE}`
        },
        events: 1,
        subscriptions: { total: 1, active: 1 },
        deliveries: { total: 1, pending: 0, delivered: 1, deadLetter: 0 }
      }]
    } });

    expect(await osCommand(["channels", "list", "--url", BASE], h.io)).toBe(0);

    expect(h.out()).toContain("managed-runs continued-channel  tenant=acct-1");
    expect(h.out()).not.toContain("CHANNEL_TITLE_INJECTION");
    expect(h.out()).not.toContain("CHANNEL_CLIPBOARD_INJECTION");
    expect(h.out()).not.toMatch(UNSAFE_TERMINAL_CHAR);
    expect(h.out().trimEnd().split("\n")).toHaveLength(2);
  });

  it("managed inventory --json preserves exact daemon data with terminal-safe escaping", async () => {
    const payload = {
      schemaVersion: "omega-os-connectors/v1",
      generatedAt: "2026-07-11T00:00:00.000Z",
      connectors: [{
        id: `git${ESC}]52;c;RAW_CLIPBOARD_PAYLOAD${BEL}hub\nraw-row`,
        name: `Git${ESC}[2JHub${BIDI_OVERRIDE}`,
        status: "available",
        origin: "catalog",
        auth: "oauth"
      }]
    };
    const h = harness({ payload });
    expect(await osCommand(["connectors", "list", "--url", BASE, "--json"], h.io)).toBe(0);
    expect(h.out()).toContain("\\u001b");
    expect(h.out()).toContain("\\u202e");
    expect(h.out()).not.toMatch(UNSAFE_TERMINAL_CHAR);
    expect(JSON.parse(h.out())).toEqual(payload);
  });

  it("escapes C1 ST + CSI/OSC breakouts in daemon JSON without changing parsed data", async () => {
    const exploit = `before${C1_ST}${C1_CSI}2J${C1_OSC}0;PWNED${C1_ST}${BIDI_OVERRIDE}${LINE_SEPARATOR}${PARAGRAPH_SEPARATOR}after`;
    const payload = {
      planes: [{ plane: exploit, registered: true }],
      registeredCount: 1,
      totalPlanes: 1
    };
    const h = harness({ payload });

    expect(await osCommand(["status", "--url", BASE, "--json"], h.io)).toBe(0);

    expect(h.out()).toContain("\\u009c\\u009b2J\\u009d0;PWNED\\u009c\\u202e\\u2028\\u2029");
    expect(h.out()).not.toMatch(UNSAFE_TERMINAL_CHAR);
    expect(JSON.parse(h.out())).toEqual(payload);
  });
});

describe("omega os — managed connector administration", () => {
  const BASE = "http://os.test";

  it("sends exact generic connect/test/disconnect requests with auth and encoded selectors", async () => {
    const connectorId = "github/team %";
    const agent = "agent/one two";
    const h = harness({ payload: {
      id: connectorId,
      status: "connected",
      connector: { id: connectorId },
      probe: { reachable: true, toolCount: 2, checkedAt: "2026-07-11T00:00:00.000Z" }
    } });

    expect(await osCommand([
      "connectors", "connect", connectorId,
      "--agent", agent,
      "--tool", "github.issue",
      "--tool", "github.pr",
      "--url", BASE,
      "--api-key", "daemon-admin"
    ], h.io)).toBe(0);
    expect(await osCommand(["connectors", "test", connectorId, "--url", BASE, "--api-key", "daemon-admin"], h.io)).toBe(0);
    expect(await osCommand([
      "connectors", "disconnect", connectorId,
      "--agent", agent,
      "--confirm",
      "--url", BASE,
      "--api-key", "daemon-admin"
    ], h.io)).toBe(0);

    expect(h.requests[0]).toEqual({
      url: "http://os.test/os/connectors/github%2Fteam%20%25/connect",
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer daemon-admin" },
      body: { agent, tools: ["github.issue", "github.pr"] }
    });
    expect(h.requests[1]).toEqual({
      url: "http://os.test/os/connectors/github%2Fteam%20%25/test",
      method: "POST",
      headers: { authorization: "Bearer daemon-admin" }
    });
    expect(h.requests[2]).toEqual({
      url: "http://os.test/os/connectors/github%2Fteam%20%25?agent=agent%2Fone+two",
      method: "DELETE",
      headers: { authorization: "Bearer daemon-admin" }
    });
  });

  it("sends exact nested OAuth status/start/remount/disconnect requests", async () => {
    const h = harness({ payload: {
      connectorId: "google/mail",
      configured: true,
      bindings: [],
      agentId: "research/team",
      authorizeUrl: "https://provider.test/oauth?state=opaque-state",
      remounted: true,
      disconnected: true
    } });
    const prefix = ["connectors", "oauth"];
    const id = "google/mail";
    const agent = "research/team";

    expect(await osCommand([...prefix, "status", id, "--url", BASE], h.io)).toBe(0);
    expect(await osCommand([...prefix, "start", id, "--agent", agent, "--url", BASE], h.io)).toBe(0);
    expect(await osCommand([...prefix, "remount", id, "--agent", agent, "--url", BASE], h.io)).toBe(0);
    expect(await osCommand([...prefix, "disconnect", id, "--agent", agent, "--confirm", "--url", BASE], h.io)).toBe(0);

    expect(h.requests).toEqual([
      { url: "http://os.test/os/connectors/google%2Fmail/oauth", method: "GET", headers: {} },
      {
        url: "http://os.test/os/connectors/google%2Fmail/oauth/start",
        method: "POST",
        headers: { "content-type": "application/json" },
        body: { agentId: agent }
      },
      {
        url: "http://os.test/os/connectors/google%2Fmail/oauth/remount",
        method: "POST",
        headers: { "content-type": "application/json" },
        body: { agentId: agent }
      },
      {
        url: "http://os.test/os/connectors/google%2Fmail/oauth",
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: { agentId: agent }
      }
    ]);
  });

  it("reads API-key credentials only from env, redacts echoes, and sends exact bodies", async () => {
    const credential = "connector-secret-value";
    const args = [
      "connectors", "api-key", "connect", "stripe/team",
      "--agent", "billing/agent",
      "--credential-env", "STRIPE_CONNECTOR_KEY",
      "--url", BASE,
      "--json"
    ];
    const h = harness({ payload: {
      accepted: true,
      connectorId: "stripe/team",
      echoedCredential: credential,
      binding: { agentId: "billing/agent", mount: { status: "mounted" } }
    } }, { STRIPE_CONNECTOR_KEY: credential });

    expect(args).not.toContain(credential);
    expect(await osCommand(args, h.io)).toBe(0);
    expect(h.requests[0]).toEqual({
      url: "http://os.test/os/connectors/stripe%2Fteam/api-key/connect",
      method: "POST",
      headers: { "content-type": "application/json" },
      body: { agentId: "billing/agent", apiKey: credential }
    });
    expect(h.out()).toContain("[REDACTED]");
    expect(h.out()).not.toContain(credential);
    expect(h.err()).not.toContain(credential);
  });

  it("sends exact API-key status/rotate/remount/disconnect requests", async () => {
    const rotated = "rotated-connector-secret";
    const h = harness({ payload: { connectorId: "stripe/team", bindings: [] } }, { ROTATED_KEY: rotated });
    const id = "stripe/team";
    const agent = "billing/agent one";

    expect(await osCommand(["connectors", "api-key", "status", id, "--agent", agent, "--url", BASE], h.io)).toBe(0);
    expect(await osCommand([
      "connectors", "api-key", "rotate", id,
      "--agent", agent,
      "--credential-env", "ROTATED_KEY",
      "--url", BASE
    ], h.io)).toBe(0);
    expect(await osCommand(["connectors", "api-key", "remount", id, "--agent", agent, "--url", BASE], h.io)).toBe(0);
    expect(await osCommand(["connectors", "api-key", "disconnect", id, "--agent", agent, "--confirm", "--url", BASE], h.io)).toBe(0);

    expect(h.requests[0]).toEqual({
      url: "http://os.test/os/connectors/stripe%2Fteam/api-key?agentId=billing%2Fagent+one",
      method: "GET",
      headers: {}
    });
    expect(h.requests[1]).toMatchObject({
      url: "http://os.test/os/connectors/stripe%2Fteam/api-key/rotate",
      method: "POST",
      body: { agentId: agent, apiKey: rotated }
    });
    expect(h.requests[2]).toMatchObject({
      url: "http://os.test/os/connectors/stripe%2Fteam/api-key/remount",
      method: "POST",
      body: { agentId: agent }
    });
    expect(h.requests[3]).toEqual({
      url: "http://os.test/os/connectors/stripe%2Fteam/api-key?agentId=billing%2Fagent+one",
      method: "DELETE",
      headers: {}
    });
    expect(h.out()).not.toContain(rotated);
  });

  it("enforces the 16 KiB API-key credential bound before sending", async () => {
    const accepted = harness({}, { CREDENTIAL: "x".repeat(16 * 1024) });
    expect(await osCommand([
      "connectors", "api-key", "connect", "stripe",
      "--agent", "billing",
      "--credential-env", "CREDENTIAL",
      "--url", BASE
    ], accepted.io)).toBe(0);
    expect(accepted.requests).toHaveLength(1);

    const rejected = harness({}, { CREDENTIAL: "x".repeat((16 * 1024) + 1) });
    expect(await osCommand([
      "connectors", "api-key", "connect", "stripe",
      "--agent", "billing",
      "--credential-env", "CREDENTIAL",
      "--url", BASE
    ], rejected.io)).toBe(1);
    expect(rejected.err()).toContain("16 KiB");
    expect(rejected.requests).toHaveLength(0);
  });

  it("never echoes a credential reflected by an error response", async () => {
    const credential = "rejected-connector-secret";
    const h = harness({ status: 422, payload: {
      code: "credential_rejected",
      message: `Provider rejected ${credential}`
    } }, { CREDENTIAL: credential });
    expect(await osCommand([
      "connectors", "api-key", "connect", "stripe",
      "--agent", "billing",
      "--credential-env", "CREDENTIAL",
      "--url", BASE
    ], h.io)).toBe(1);
    expect(h.err()).toContain("[REDACTED]");
    expect(h.err()).not.toContain(credential);
    expect(h.out()).not.toContain(credential);
  });
});

describe("omega os — managed channel reads and administration", () => {
  const BASE = "http://os.test";

  it("encodes every read route and bounds payload-free human event rows", async () => {
    const h = harness({ payload: {
      channelId: "alerts/team %",
      total: 2,
      items: [
        {
          id: "event-one",
          seq: 1,
          at: "2026-07-11T00:00:00.000Z",
          agentId: "agent/one",
          eventId: "provider-1",
          payload: { secret: "HUMAN_PAYLOAD_MUST_NOT_PRINT" },
          eventType: "release/published",
          version: 2,
          digest: "sha256:one",
          createdAt: "2026-07-11T00:00:00.000Z",
          subscriptionId: "sub/one",
          selected: 2,
          from: "2026-07-10T00:00:00.000Z",
          to: "2026-07-11T00:00:00.000Z"
        },
        { id: "event-two", seq: 2, at: "later", agentId: "agent/two" }
      ],
      event: {
        id: "event/one",
        seq: 1,
        at: "2026-07-11T00:00:00.000Z",
        agentId: "agent/one",
        payload: { secret: "SINGLE_EVENT_PAYLOAD_MUST_NOT_PRINT" }
      },
      subscriptions: [
        { id: "sub/one", status: "active", agentId: "agent/one", eventTypes: ["run.started"], hasSigningSecret: true },
        { id: "sub-two", status: "disabled", hasSigningSecret: false }
      ],
      subscription: { id: "sub/one", status: "active", hasSigningSecret: true, headerNames: ["x-safe-name"] },
      deliveries: [
        { id: "del/one", status: "dead_letter", subscriptionId: "sub/one", attempts: 3, targetUrl: "https://secret-endpoint.test/token" },
        { id: "del-two", status: "delivered", subscriptionId: "sub-two", attempts: 1 }
      ],
      eventSchema: { id: "schema-1", eventType: "release/published", version: 2, digest: "sha256:one", createdAt: "now", schema: { secret: true } },
      replay: { id: "replay/one", subscriptionId: "sub/one", selected: 2, limit: 10, truncated: false, from: "from", to: "to" }
    } });
    const channel = "alerts/team %";

    expect(await osCommand(["channels", "events", channel, "--agent", "agent/one two", "--limit", "1", "--url", BASE], h.io)).toBe(0);
    const boundedOutput = h.out();
    expect(boundedOutput).toContain("event-one");
    expect(boundedOutput).not.toContain("event-two");
    expect(boundedOutput).not.toContain("HUMAN_PAYLOAD_MUST_NOT_PRINT");

    expect(await osCommand(["channels", "event", channel, "event/one", "--url", BASE], h.io)).toBe(0);
    expect(await osCommand(["channels", "subscriptions", channel, "--limit", "1", "--url", BASE], h.io)).toBe(0);
    expect(await osCommand(["channels", "subscription", channel, "sub/one", "--url", BASE], h.io)).toBe(0);
    expect(await osCommand(["channels", "deliveries", channel, "event/one", "--limit", "1", "--url", BASE], h.io)).toBe(0);
    expect(await osCommand(["channels", "schemas", channel, "--limit", "1", "--url", BASE], h.io)).toBe(0);
    expect(await osCommand(["channels", "schemas", channel, "release/published", "2", "--url", BASE], h.io)).toBe(0);
    expect(await osCommand(["channels", "replays", channel, "--limit", "1", "--url", BASE], h.io)).toBe(0);
    expect(await osCommand(["channels", "replays", channel, "replay/one", "--url", BASE], h.io)).toBe(0);

    expect(h.requests.map(({ url, method }) => ({ url, method }))).toEqual([
      { url: "http://os.test/os/channels/alerts%2Fteam%20%25/events?agentId=agent%2Fone+two", method: "GET" },
      { url: "http://os.test/os/channels/alerts%2Fteam%20%25/events/event%2Fone", method: "GET" },
      { url: "http://os.test/os/channels/alerts%2Fteam%20%25/subscriptions", method: "GET" },
      { url: "http://os.test/os/channels/alerts%2Fteam%20%25/subscriptions/sub%2Fone", method: "GET" },
      { url: "http://os.test/os/channels/alerts%2Fteam%20%25/events/event%2Fone/deliveries", method: "GET" },
      { url: "http://os.test/os/channels/alerts%2Fteam%20%25/schemas", method: "GET" },
      { url: "http://os.test/os/channels/alerts%2Fteam%20%25/schemas/release%2Fpublished/2", method: "GET" },
      { url: "http://os.test/os/channels/alerts%2Fteam%20%25/replays", method: "GET" },
      { url: "http://os.test/os/channels/alerts%2Fteam%20%25/replays/replay%2Fone", method: "GET" }
    ]);
    expect(h.out()).not.toContain("SINGLE_EVENT_PAYLOAD_MUST_NOT_PRINT");
    expect(h.out()).not.toContain("secret-endpoint.test");
  });

  it("prints channel payloads only when --json is explicit", async () => {
    const payload = {
      channelId: "alerts",
      event: { id: "evt-1", seq: 1, at: "now", agentId: "agent", payload: { marker: "EXPLICIT_JSON_PAYLOAD" } }
    };
    const human = harness({ payload });
    expect(await osCommand(["channels", "event", "alerts", "evt-1", "--url", BASE], human.io)).toBe(0);
    expect(human.out()).not.toContain("EXPLICIT_JSON_PAYLOAD");

    const json = harness({ payload });
    expect(await osCommand(["channels", "event", "alerts", "evt-1", "--url", BASE, "--json"], json.io)).toBe(0);
    expect(JSON.parse(json.out())).toEqual(payload);
    expect(json.out()).toContain("EXPLICIT_JSON_PAYLOAD");
  });

  it("sends exact subscribe/rotate/test/emit/redrive/disable requests without echoing secrets", async () => {
    const signingSecret = "subscribe-signing-secret-value";
    const rotatedSecret = "rotated-signing-secret-value";
    const targetUrl = "https://hooks.example/events?token=hook-token";
    const h = harness({ payload: {
      channelId: "alerts/team %",
      echoedSecret: signingSecret,
      subscription: { id: "sub/one", status: "active" },
      delivery: { id: "del/one", status: "delivered" },
      deliveries: [{ id: "del/one", status: "delivered" }],
      counts: { delivered: 1 }
    } }, {
      SUBSCRIBE_SECRET: signingSecret,
      ROTATED_SECRET: rotatedSecret
    });
    const channel = "alerts/team %";

    expect(await osCommand([
      "channels", "subscribe", channel,
      "--url", targetUrl,
      "--description", "release endpoint",
      "--agent", "release/agent",
      "--event-type", "run.started",
      "--event-type", "run.completed",
      "--signing-secret-env", "SUBSCRIBE_SECRET",
      "--server", BASE,
      "--api-key", "daemon-admin"
    ], h.io)).toBe(0);
    expect(await osCommand([
      "channels", "rotate-secret", channel, "sub/one",
      "--signing-secret-env", "ROTATED_SECRET",
      "--url", BASE,
      "--api-key", "daemon-admin"
    ], h.io)).toBe(0);
    expect(await osCommand(["channels", "test", channel, "sub/one", "--url", BASE, "--api-key", "daemon-admin"], h.io)).toBe(0);
    expect(await osCommand([
      "channels", "emit", channel, "event/one",
      "--subscription", "sub/one",
      "--confirm",
      "--url", BASE,
      "--api-key", "daemon-admin"
    ], h.io)).toBe(0);
    expect(await osCommand([
      "channels", "redrive", channel, "event/one", "del/one",
      "--confirm",
      "--url", BASE,
      "--api-key", "daemon-admin"
    ], h.io)).toBe(0);
    expect(await osCommand([
      "channels", "disable", channel, "sub/one",
      "--confirm",
      "--url", BASE,
      "--api-key", "daemon-admin"
    ], h.io)).toBe(0);

    expect(h.requests[0]).toEqual({
      url: "http://os.test/os/channels/alerts%2Fteam%20%25/subscriptions",
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer daemon-admin" },
      body: {
        url: targetUrl,
        description: "release endpoint",
        agentId: "release/agent",
        eventTypes: ["run.started", "run.completed"],
        signingSecret
      }
    });
    expect(h.requests[1]).toMatchObject({
      url: "http://os.test/os/channels/alerts%2Fteam%20%25/subscriptions/sub%2Fone/signing-secret",
      method: "POST",
      body: { signingSecret: rotatedSecret }
    });
    expect(h.requests[2]).toEqual({
      url: "http://os.test/os/channels/alerts%2Fteam%20%25/subscriptions/sub%2Fone/test",
      method: "POST",
      headers: { authorization: "Bearer daemon-admin" }
    });
    expect(h.requests[3]).toMatchObject({
      url: "http://os.test/os/channels/alerts%2Fteam%20%25/events/event%2Fone/emit",
      method: "POST",
      body: { subscriptionId: "sub/one" }
    });
    expect(h.requests[4]).toEqual({
      url: "http://os.test/os/channels/alerts%2Fteam%20%25/events/event%2Fone/deliveries/del%2Fone/redrive",
      method: "POST",
      headers: { authorization: "Bearer daemon-admin" }
    });
    expect(h.requests[5]).toEqual({
      url: "http://os.test/os/channels/alerts%2Fteam%20%25/subscriptions/sub%2Fone",
      method: "DELETE",
      headers: { authorization: "Bearer daemon-admin" }
    });
    expect(h.out()).not.toContain(signingSecret);
    expect(h.out()).not.toContain(rotatedSecret);
    expect(h.out()).not.toContain("hook-token");
  });
});

describe("omega os — bounded response and one-shot mutation controls", () => {
  it("rejects an oversized streamed response without printing its body", async () => {
    const err: string[] = [];
    let requests = 0;
    const io: OsCommandIo = {
      stdout: { write: () => true },
      stderr: { write: (chunk: string | Uint8Array) => ((err.push(chunk.toString())), true) },
      fetch: (async () => {
        requests += 1;
        return new Response(new Uint8Array((1024 * 1024) + 1).fill(0x61), {
          status: 200,
          headers: { "content-type": "application/json" }
        });
      }) as typeof fetch
    };
    expect(await osCommand(["status", "--url", "http://os.test"], io)).toBe(1);
    expect(requests).toBe(1);
    expect(err.join("")).toContain("response_too_large");
    expect(err.join("")).toContain("1 MiB");
    expect(err.join("")).not.toContain("aaaa");
  });

  it("rejects advertised oversized and malformed UTF-8 responses", async () => {
    const errors: string[] = [];
    let mode: "length" | "utf8" = "length";
    const io: OsCommandIo = {
      stdout: { write: () => true },
      stderr: { write: (chunk: string | Uint8Array) => ((errors.push(chunk.toString())), true) },
      fetch: (async () => mode === "length"
        ? new Response("{}", { status: 200, headers: { "content-length": String((1024 * 1024) + 1) } })
        : new Response(new Uint8Array([0xc3, 0x28]), { status: 200 })) as typeof fetch
    };

    expect(await osCommand(["status", "--url", "http://os.test"], io)).toBe(1);
    mode = "utf8";
    expect(await osCommand(["status", "--url", "http://os.test"], io)).toBe(1);
    expect(errors.join("")).toContain("response_too_large");
    expect(errors.join("")).toContain("invalid_utf8_response");
  });

  it("never retries an ambiguous mutation", async () => {
    const err: string[] = [];
    let requests = 0;
    const io: OsCommandIo = {
      stdout: { write: () => true },
      stderr: { write: (chunk: string | Uint8Array) => ((err.push(chunk.toString())), true) },
      fetch: (async () => {
        requests += 1;
        throw new Error("connection reset after write");
      }) as typeof fetch
    };
    expect(await osCommand([
      "channels", "emit", "alerts", "evt-1", "--confirm", "--url", "http://os.test"
    ], io)).toBe(1);
    expect(requests).toBe(1);
    expect(err.join("")).toContain("outcome may be unknown");
    expect(err.join("")).toContain("not retried");
  });
});

describe("omega os — target + auth resolution", () => {
  it("resolves --url/--api-key and sends a Bearer header", async () => {
    const h = harness();
    await osCommand(["status", "--url", "http://os.test/", "--api-key", "sekret"], h.io);
    expect(h.requests[0]!.headers.authorization).toBe("Bearer sekret");
    expect(h.requests[0]!.url).toBe("http://os.test/os/status"); // trailing slash trimmed
  });

  it("falls back to OMEGA_OS_URL / OMEGA_OS_API_KEY from the env", async () => {
    const h = harness({}, { OMEGA_OS_URL: "http://env-os.test", OMEGA_OS_API_KEY: "env-key" });
    await osCommand(["status"], h.io);
    expect(h.requests[0]!.url).toBe("http://env-os.test/os/status");
    expect(h.requests[0]!.headers.authorization).toBe("Bearer env-key");
  });

  it("sends no auth header when no key is configured", async () => {
    const h = harness();
    await osCommand(["status", "--url", "http://os.test"], h.io);
    expect(h.requests[0]!.headers.authorization).toBeUndefined();
  });

  it("does not print URL userinfo while retaining an explicit daemon location", async () => {
    const h = harness({ payload: { connectors: [] } });
    await osCommand(["connectors", "list", "--url", "http://operator:password@os.test"], h.io);
    expect(h.out()).toContain("Connectors @ http://os.test");
    expect(h.out()).not.toContain("operator");
    expect(h.out()).not.toContain("password");
  });
});

describe("omega os — typed error mapping (clear message, non-zero exit)", () => {
  const cases: ReadonlyArray<{ status: number; needle: string }> = [
    { status: 401, needle: "Unauthorized (401)" },
    { status: 403, needle: "Forbidden (403)" },
    { status: 404, needle: "Not found (404)" },
    { status: 409, needle: "Conflict (409" },
    { status: 422, needle: "Unprocessable (422)" },
    { status: 503, needle: "Unavailable (503)" }
  ];
  for (const { status, needle } of cases) {
    it(`maps HTTP ${status} to a clear message`, async () => {
      const h = harness({ status, payload: { ok: false, code: "err", message: "the daemon said no" } });
      const code = await osCommand(["processes", "pause", "p1", "--url", "http://os.test"], h.io);
      expect(code).toBe(1);
      expect(h.err()).toContain(needle);
      expect(h.err()).toContain("the daemon said no");
    });
  }

  it("reports an unreachable daemon without throwing", async () => {
    const io: OsCommandIo = {
      stdout: { write: () => true },
      stderr: { write: (c: string | Uint8Array) => ((errBuf.push(c.toString())), true) },
      fetch: (async () => {
        throw new Error("ECONNREFUSED");
      }) as typeof fetch
    };
    const errBuf: string[] = [];
    const code = await osCommand(["status", "--url", "http://127.0.0.1:1"], io);
    expect(code).toBe(1);
    expect(errBuf.join("")).toContain("Could not reach the Omega OS daemon");
  });

  const managedCases: ReadonlyArray<{ args: readonly string[]; status: number; needle: string }> = [
    { args: ["connectors", "list"], status: 401, needle: "Unauthorized (401)" },
    { args: ["channels", "list"], status: 403, needle: "Forbidden (403)" },
    { args: ["connectors", "show", "missing/id"], status: 404, needle: "Not found (404)" },
    { args: ["connectors", "tools", "github"], status: 503, needle: "Unavailable (503)" }
  ];
  for (const { args, status, needle } of managedCases) {
    it(`maps managed inventory HTTP ${status} through the shared renderer`, async () => {
      const h = harness({ status, payload: { ok: false, code: "managed_error", message: "managed read failed" } });
      expect(await osCommand([...args, "--url", "http://os.test"], h.io)).toBe(1);
      expect(h.err()).toContain(needle);
      expect(h.err()).toContain("managed read failed");
      expect(h.requests).toHaveLength(1);
      expect(h.requests[0]!.method).toBe("GET");
    });
  }

  it("sanitizes daemon-provided managed inventory error text", async () => {
    const h = harness({
      status: 422,
      payload: {
        code: `managed${ESC}[2J_error`,
        message: `failed${ESC}]0;ERROR_TITLE_INJECTION${BEL}\nforged error row${BIDI_OVERRIDE}`
      }
    });

    expect(await osCommand(["connectors", "list", "--url", "http://os.test"], h.io)).toBe(1);

    expect(h.err()).toContain("managed_error: failed forged error row");
    expect(h.err()).not.toContain("ERROR_TITLE_INJECTION");
    expect(h.err()).not.toMatch(UNSAFE_TERMINAL_CHAR);
    expect(h.err().trimEnd().split("\n")).toHaveLength(1);
  });
});
