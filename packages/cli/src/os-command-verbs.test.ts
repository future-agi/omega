// `omega os` verbs the main suite does not reach: unknown verbs, missing arguments (no request is sent),
// the exact method/path/body of rollback, OAuth and API-key administration, and channel subscriptions.
// Secrets travel only from the named environment variable into the request body, never through argv, and are
// never echoed back on stdout/stderr.

import { describe, expect, it } from "vitest";
import { osCommand, type OsCommandIo } from "./os-command.js";

interface Sent { readonly url: string; readonly method: string; readonly headers: Record<string, string>; readonly body?: unknown }

function harness(response: { status?: number; payload?: unknown } = {}, env: Record<string, string> = {}) {
  const requests: Sent[] = [];
  let out = "";
  let err = "";
  const io: OsCommandIo = {
    stdout: { write: (c: string | Uint8Array) => ((out += c.toString()), true) },
    stderr: { write: (c: string | Uint8Array) => ((err += c.toString()), true) },
    env,
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(init?.headers ?? {})) headers[k.toLowerCase()] = String(v);
      requests.push({ url: String(input), method: init?.method ?? "GET", headers, ...(init?.body !== undefined ? { body: JSON.parse(String(init.body)) as unknown } : {}) });
      return new Response(JSON.stringify(response.payload ?? {}), { status: response.status ?? 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch
  };
  return { io, requests, out: () => out, err: () => err };
}

const URL_FLAG = ["--url", "http://os.test"];

describe("unknown verbs and missing arguments never reach the network", () => {
  it.each([
    [["processes", "teleport"], /Unknown os processes verb: teleport/u],
    [["promotions", "teleport"], /Unknown os promotions verb: teleport/u],
    [["connectors", "teleport"], /Unknown os connectors verb: teleport/u],
    [["connectors", "oauth", "teleport", "gh"], /Unknown os connectors oauth verb: teleport/u],
    [["connectors", "api-key", "teleport", "gh"], /Unknown os connectors api-key verb: teleport/u],
    [["channels", "teleport"], /Unknown os channels verb: teleport/u]
  ])("`omega os %j` exits 1 and says so", async (args, message) => {
    const h = harness();
    expect(await osCommand([...args, ...URL_FLAG], h.io)).toBe(1);
    expect(h.err()).toMatch(message);
    expect(h.requests).toHaveLength(0);
  });

  it.each([
    [["processes", "inspect"]],
    [["processes", "events"]],
    [["processes", "kill"]],
    [["promotions", "inspect"]],
    [["promotions", "rollback"]],
    [["promotions", "rollback", "p1"]],
    [["connectors", "oauth", "start"]],
    [["connectors", "oauth", "start", "gh"]],
    [["connectors", "oauth", "remount", "gh"]],
    [["connectors", "oauth", "disconnect", "gh", "--agent", "a"]],
    [["connectors", "api-key", "connect", "gh", "--agent", "a"]],
    [["connectors", "api-key", "remount", "gh"]],
    [["connectors", "api-key", "disconnect", "gh", "--agent", "a"]],
    [["channels", "events"]],
    [["channels", "event", "c"]],
    [["channels", "schemas", "c", "evt"]],
    [["channels", "rotate-secret", "c", "s"]],
    [["channels", "disable", "c", "s"]],
    [["channels", "emit", "c", "e"]]
  ])("`omega os %j` is a usage error with no request", async (args) => {
    const h = harness();
    expect(await osCommand([...args, ...URL_FLAG], h.io)).toBe(1);
    expect(h.err()).toMatch(/omega os/u);
    expect(h.requests).toHaveLength(0);
  });
});

describe("a flag in the id position is never taken for an id", () => {
  it("`processes inspect --url X` is a usage error, not a request for /os/processes/--url", async () => {
    const h = harness();
    expect(await osCommand(["processes", "inspect", "--api-key", "k", "--url", "http://os.test"], h.io)).toBe(1);
    expect(h.requests).toHaveLength(0);
  });

  it("`channels subscribe <channel>` without --url is a usage error (using --server for the daemon)", async () => {
    const h = harness();
    expect(await osCommand(["channels", "subscribe", "c", "--server", "http://os.test"], h.io)).toBe(1);
    expect(h.requests).toHaveLength(0);
  });
});

describe("promotions rollback", () => {
  it("POSTs the reason and actor to the promotion's rollback route and says what it rolled back", async () => {
    const h = harness({ payload: { ok: true } });
    expect(await osCommand(["promotions", "rollback", "promo/1", "--reason", "regressed", "--actor", "alice", ...URL_FLAG], h.io)).toBe(0);
    expect(h.requests).toEqual([expect.objectContaining({ method: "POST", url: "http://os.test/os/promotions/promo%2F1/rollback", body: { reason: "regressed", actor: "alice" } })]);
    expect(h.out()).toContain("Rolled back promotion promo/1 (regressed).");
  });

  it("a 409 from the server is a non-zero exit with a message, not a success line", async () => {
    const h = harness({ status: 409, payload: { error: "already rolled back" } });
    expect(await osCommand(["promotions", "rollback", "p1", "--reason", "x", ...URL_FLAG], h.io)).not.toBe(0);
    expect(h.out()).not.toContain("Rolled back");
    expect(h.err().length).toBeGreaterThan(0);
  });
});

describe("processes events and control verbs", () => {
  it("events carries --since and --limit as query parameters", async () => {
    const h = harness({ payload: { events: [] } });
    expect(await osCommand(["processes", "events", "p1", "--since", "5", "--limit", "10", ...URL_FLAG], h.io)).toBe(0);
    expect(h.requests[0]).toMatchObject({ method: "GET", url: "http://os.test/os/processes/p1/events?since=5&limit=10" });
  });

  it("kill POSTs reason, category and actor", async () => {
    const h = harness({ payload: { id: "p1", status: "killed" } });
    await osCommand(["processes", "kill", "p1", "--reason", "runaway", "--category", "budget", "--actor", "bob", ...URL_FLAG], h.io);
    expect(h.requests[0]).toMatchObject({ method: "POST", url: "http://os.test/os/processes/p1/kill", body: { reason: "runaway", category: "budget", actor: "bob" } });
  });
});

describe("connector OAuth administration", () => {
  it("status reads, start and remount POST the agent id, disconnect needs --confirm and DELETEs with the agent in the body", async () => {
    const h = harness({ payload: { connected: true } });
    expect(await osCommand(["connectors", "oauth", "status", "gh", ...URL_FLAG], h.io)).toBe(0);
    expect(await osCommand(["connectors", "oauth", "remount", "gh", "--agent", "agent-1", ...URL_FLAG], h.io)).toBe(0);
    expect(await osCommand(["connectors", "oauth", "disconnect", "gh", "--agent", "agent-1", "--confirm", ...URL_FLAG], h.io)).toBe(0);
    expect(h.requests.map((r) => `${r.method} ${r.url.replace("http://os.test", "")}`)).toEqual([
      "GET /os/connectors/gh/oauth",
      "POST /os/connectors/gh/oauth/remount",
      "DELETE /os/connectors/gh/oauth"
    ]);
    expect(h.requests[1]!.body).toEqual({ agentId: "agent-1" });
    expect(h.requests[2]!.body).toEqual({ agentId: "agent-1" });
    expect(h.out()).toContain("Disconnected OAuth connector gh from agent agent-1.");
  });

  it("refuses account authority flags: authority comes from authentication", async () => {
    const h = harness();
    const code = await osCommand(["connectors", "oauth", "status", "gh", "--accountId", "other", ...URL_FLAG], h.io).catch(() => 1);
    expect(code).not.toBe(0);
    expect(h.requests).toHaveLength(0);
  });
});

describe("connector API-key administration", () => {
  const SECRET = "sk-test-SECRET-value-1234567890";

  it("connect sends the key from the named env var in the body, to the right route, and never prints it", async () => {
    const h = harness({ payload: { ok: true, echoed: SECRET } }, { MY_KEY: SECRET });
    expect(await osCommand(["connectors", "api-key", "connect", "stripe", "--agent", "a1", "--credential-env", "MY_KEY", ...URL_FLAG], h.io)).toBe(0);
    expect(h.requests).toEqual([expect.objectContaining({ method: "POST", url: "http://os.test/os/connectors/stripe/api-key/connect", body: { agentId: "a1", apiKey: SECRET } })]);
    expect(h.out()).toContain("Connected API-key connector stripe for agent a1.");
    expect(h.out()).not.toContain(SECRET);
    expect(h.err()).not.toContain(SECRET);
  });

  it("rotate says Rotated; a missing, empty or malformed env var name is refused before any request", async () => {
    const h = harness({}, { MY_KEY: SECRET, EMPTY: "" });
    expect(await osCommand(["connectors", "api-key", "rotate", "stripe", "--agent", "a1", "--credential-env", "MY_KEY", ...URL_FLAG], h.io)).toBe(0);
    expect(h.out()).toContain("Rotated API-key connector stripe for agent a1.");
    const before = h.requests.length;
    for (const envName of ["NOPE", "EMPTY", "1bad name"]) {
      const code = await osCommand(["connectors", "api-key", "connect", "stripe", "--agent", "a1", "--credential-env", envName, ...URL_FLAG], h.io).catch(() => 1);
      expect(code).not.toBe(0);
    }
    expect(h.requests).toHaveLength(before);
  });

  it("a credential passed on argv is refused outright", async () => {
    const h = harness({}, { MY_KEY: SECRET });
    const code = await osCommand(["connectors", "api-key", "connect", "stripe", "--agent", "a1", "--credential-env", "MY_KEY", "--credential", SECRET, ...URL_FLAG], h.io).catch(() => 1);
    expect(code).not.toBe(0);
    expect(h.requests).toHaveLength(0);
  });

  it("an over-limit credential (16 KiB) is refused without being sent", async () => {
    const h = harness({}, { BIG: "k".repeat(16 * 1024 + 1) });
    const code = await osCommand(["connectors", "api-key", "connect", "stripe", "--agent", "a1", "--credential-env", "BIG", ...URL_FLAG], h.io).catch(() => 1);
    expect(code).not.toBe(0);
    expect(h.requests).toHaveLength(0);
  });

  it("status passes the agent as a query, remount POSTs the agent, disconnect DELETEs with the agent in the query", async () => {
    const h = harness({ payload: { connected: false } });
    await osCommand(["connectors", "api-key", "status", "stripe", "--agent", "a 1", ...URL_FLAG], h.io);
    await osCommand(["connectors", "api-key", "remount", "stripe", "--agent", "a1", ...URL_FLAG], h.io);
    await osCommand(["connectors", "api-key", "disconnect", "stripe", "--agent", "a1", "--confirm", ...URL_FLAG], h.io);
    expect(h.requests.map((r) => `${r.method} ${r.url.replace("http://os.test", "")}`)).toEqual([
      "GET /os/connectors/stripe/api-key?agentId=a+1",
      "POST /os/connectors/stripe/api-key/remount",
      "DELETE /os/connectors/stripe/api-key?agentId=a1"
    ]);
  });
});

describe("channel subscriptions", () => {
  it("subscribe sends the url, description, agent, event types and a signing secret from the env, and never prints the secret", async () => {
    const SECRET = "whsec_ABCDEF0123456789";
    const h = harness({ payload: { id: "sub-1" } }, { HOOK_SECRET: SECRET });
    const code = await osCommand([
      "channels", "subscribe", "orders", "--url", "https://example.test/hook", "--description", "orders hook", "--agent", "a1",
      "--event-type", "order.created", "--event-type", "order.paid", "--signing-secret-env", "HOOK_SECRET", "--server", "http://os.test"
    ], h.io);
    expect(code).toBe(0);
    expect(h.requests[0]).toMatchObject({
      method: "POST",
      url: "http://os.test/os/channels/orders/subscriptions",
      body: { url: "https://example.test/hook", description: "orders hook", agentId: "a1", eventTypes: ["order.created", "order.paid"], signingSecret: SECRET }
    });
    expect(h.out() + h.err()).not.toContain(SECRET);
  });

  it("schemas: a non-integer version is a usage error; a valid pair reads that exact schema", async () => {
    const bad = harness();
    expect(await osCommand(["channels", "schemas", "orders", "order.created", "latest", ...URL_FLAG], bad.io)).toBe(1);
    expect(bad.requests).toHaveLength(0);
    const ok = harness({ payload: { schema: {} } });
    await osCommand(["channels", "schemas", "orders", "order.created", "2", ...URL_FLAG], ok.io);
    expect(ok.requests[0]).toMatchObject({ method: "GET", url: "http://os.test/os/channels/orders/schemas/order.created/2" });
  });

  it("disable DELETEs the subscription only with --confirm", async () => {
    const h = harness({ payload: {} });
    expect(await osCommand(["channels", "disable", "orders", "sub-1", "--confirm", ...URL_FLAG], h.io)).toBe(0);
    expect(h.requests[0]).toMatchObject({ method: "DELETE", url: "http://os.test/os/channels/orders/subscriptions/sub-1" });
    expect(h.out()).toContain("Disabled subscription sub-1 on channel orders.");
  });

  it("rotate-secret POSTs the new secret from the env", async () => {
    const h = harness({ payload: {} }, { NEW_SECRET: "whsec_rotated_999" });
    expect(await osCommand(["channels", "rotate-secret", "orders", "sub-1", "--signing-secret-env", "NEW_SECRET", ...URL_FLAG], h.io)).toBe(0);
    expect(h.requests[0]).toMatchObject({ method: "POST", url: "http://os.test/os/channels/orders/subscriptions/sub-1/signing-secret", body: { signingSecret: "whsec_rotated_999" } });
    expect(h.out()).not.toContain("whsec_rotated_999");
  });
});
