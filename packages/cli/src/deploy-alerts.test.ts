import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { COMPLETION_SPEC } from "./completions-templates.js";
import { safeLabel } from "./deploy-alerts.js";
import { deployCommand, deployHelp } from "./deploy-command.js";
import { OPTION_SOURCES } from "./help-option-sources-data.js";

// Loopback EE control-plane fixture (fetch stub on 127.0.0.1) for the frozen alert routes in customer-openapi.v1.json
// (hosted deployment alerts API v1): listWorkspaceDeploymentAlerts, createWorkspaceDeploymentAlert,
// deleteWorkspaceDeploymentAlert and listWorkspaceDeploymentAlertNotificationTargets. No daemon or external network.
const BASE = "http://127.0.0.1:43123/omega", ID = "dep-0123456789abcdef", VERSION = "omega-workspace-deployments/v1";
const ALERT_ID = "alert-01234567-89ab-cdef-0123-456789abcdef";
const directories: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

function capture(env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env } };
}
async function remote(command: readonly string[], flags: readonly string[] = []) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-deploy-alerts-")); directories.push(dir);
  const file = path.join(dir, "token"), token = randomUUID(); await writeFile(file, `${token}\n`, { mode: 0o600 });
  return { file, token, args: ["alerts", ...command, "--control-plane", BASE, "--token-file", file, "--name", "sample", ...flags] };
}
type Request = { url: URL; method: string; headers: Headers; body: unknown };
type Reply = { body?: unknown; status?: number };
const RULES = [
  { id: ALERT_ID, metric: "error_rate", threshold: 0.05, windowMinutes: 15, minCalls: 20, notificationSubscriptionId: "sub_ops.pager:main",
    state: "firing", since: "2026-11-16T10:00:00.000Z", value: 0.125, futureField: "ignored" },
  { id: "alert-11111111-2222-3333-4444-555555555555", metric: "p95_ms", threshold: 800, windowMinutes: 5, minCalls: 1,
    state: "insufficient_data", since: "2026-11-16T10:05:00.000Z", value: null }
];
function stub(handle: (request: Request) => Reply | undefined = () => undefined) {
  const requests: Request[] = [];
  // The contract's create: 201 for a new rule; 200 and the originally accepted rule for a replayed Idempotency-Key, even
  // after the rule was deleted (a replay never recreates it).
  const accepted = new Map<string, unknown>();
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    if (url.origin !== new URL(BASE).origin) throw new Error("Unexpected fixture origin");
    const request = { url, method: init?.method ?? "GET", headers: new Headers(init?.headers), body: typeof init?.body === "string" ? JSON.parse(init.body) as unknown : undefined };
    requests.push(request);
    const route = url.pathname.substring(new URL(BASE).pathname.length), custom = handle(request);
    let reply: Reply;
    if (custom !== undefined) reply = custom;
    else if (route === "/workspace/deployments") reply = { body: { deployments: [{ id: ID, name: "sample", revision: 1, status: "live", url: null, studioUrl: null, message: null, liveRevision: 1 }] } };
    else if (route === `/workspace/deployments/${ID}/alerts` && request.method === "GET") reply = { body: { schemaVersion: VERSION, alerts: RULES } };
    else if (route === `/workspace/deployments/${ID}/alerts` && request.method === "POST") {
      const rule = request.body as Record<string, unknown>, key = request.headers.get("idempotency-key") ?? "";
      const original = accepted.get(key);
      if (original !== undefined) reply = { status: 200, body: original };
      else { reply = { status: 201, body: { schemaVersion: VERSION, id: ALERT_ID, minCalls: 20, ...rule } }; accepted.set(key, reply.body); }
    } else if (route === `/workspace/deployments/${ID}/alerts/${ALERT_ID}` && request.method === "DELETE") reply = { body: { schemaVersion: VERSION, deleted: ALERT_ID } };
    else if (route === `/workspace/deployments/${ID}/alerts/notification-targets`) reply = { body: { schemaVersion: VERSION, targets: [{ id: "sub_ops.pager:main", name: "Ops pager", channel: "slack" }] } };
    else throw new Error(`Unexpected fixture route ${request.method} ${route}`);
    return new Response(reply.body === undefined ? null : JSON.stringify(reply.body), { status: reply.status ?? 200, headers: { "content-type": "application/json" } });
  });
  return requests;
}
const alertRequests = (requests: readonly Request[]) => requests.filter((request) => request.url.pathname.includes("/alerts"));

describe("omega deploy alerts", () => {
  it("advertises list, create, delete and targets with every rule flag", () => {
    const help = deployHelp();
    for (const text of ["omega deploy alerts list", "omega deploy alerts create", "omega deploy alerts delete <alertId>", "omega deploy alerts targets",
      "--metric <error_rate|p95_ms|restarts>", "--threshold <n>", "--window <5|15|60>", "--min-calls <n>", "--notify <target-id>", "--idempotency-key <key>"]) {
      expect(help).toContain(text);
    }
  });

  it("has a deploy help-option source row for every new option and a completion entry", () => {
    for (const option of ["--metric", "--threshold", "--window", "--min-calls", "--notify", "--idempotency-key"]) {
      expect(OPTION_SOURCES.some((row) => row.options.includes(option) && (row.families ?? []).includes("deploy")), option).toBe(true);
    }
    const deploy = COMPLETION_SPEC.commands.find((command) => command.name === "deploy");
    expect(deploy?.subcommands?.some((sub) => sub.name === "alerts")).toBe(true);
  });

  it("list prints one row per rule, ignoring unknown fields, and reads with the bearer only", async () => {
    const requests = stub(), input = await remote(["list"]), run = capture();
    expect(await deployCommand(input.args, run.io)).toBe(0);
    const reads = alertRequests(requests);
    expect(reads).toHaveLength(1);
    expect(reads[0]!.method).toBe("GET");
    expect(reads[0]!.headers.get("authorization")).toBe(`Bearer ${input.token}`);
    expect(reads[0]!.headers.get("idempotency-key")).toBeNull();
    const text = run.out.join("\n");
    expect(text).toContain(ALERT_ID);
    expect(text).toContain("error_rate");
    expect(text).toContain("firing");
    expect(text).toContain("p95_ms");
    expect(text).toContain("800 ms");
    expect(text).toContain("insufficient_data");
    expect(text).not.toContain("futureField");
    expect(text).not.toContain(input.token);
    expect(run.err).toEqual([]);
  });

  it("list --json prints the validated page", async () => {
    stub(); const input = await remote(["list"], ["--json"]), run = capture();
    expect(await deployCommand(input.args, run.io)).toBe(0);
    const value = JSON.parse(run.out.join("\n")) as { deployment: unknown; alerts: Record<string, unknown>[] };
    expect(value.deployment).toEqual({ id: ID, name: "sample" });
    expect(value.alerts).toHaveLength(2);
    expect(value.alerts[0]).toEqual({ id: ALERT_ID, metric: "error_rate", threshold: 0.05, windowMinutes: 15, minCalls: 20,
      notificationSubscriptionId: "sub_ops.pager:main", state: "firing", since: "2026-11-16T10:00:00.000Z", value: 0.125 });
    expect(value.alerts[1]).toMatchObject({ notificationSubscriptionId: null, value: null });
  });

  it("list says so when there are no rules", async () => {
    stub((request) => request.url.pathname.endsWith("/alerts") ? { body: { schemaVersion: VERSION, alerts: [] } } : undefined);
    const input = await remote(["list"]), run = capture();
    expect(await deployCommand(input.args, run.io)).toBe(0);
    expect(run.out.join("\n")).toContain("No alert rules");
  });

  it("an invalid response exits 1 with invalid response", async () => {
    stub((request) => request.url.pathname.endsWith("/alerts") ? { body: { schemaVersion: VERSION, alerts: [{ ...RULES[0], state: undefined }] } } : undefined);
    const input = await remote(["list"]), run = capture();
    expect(await deployCommand(input.args, run.io)).toBe(1);
    expect(run.err.join("\n")).toMatch(/invalid/);
  });

  it("create sends ONE POST of the rule with a fresh UUID Idempotency-Key and prints the created rule", async () => {
    const requests = stub(), input = await remote(["create"], ["--metric", "p95_ms", "--threshold", "800", "--window", "5", "--yes"]), run = capture();
    expect(await deployCommand(input.args, run.io)).toBe(0);
    const posts = requests.filter((request) => request.method === "POST");
    expect(posts).toHaveLength(1);
    expect(posts[0]!.url.pathname).toBe(`/omega/workspace/deployments/${ID}/alerts`);
    expect(posts[0]!.body).toEqual({ metric: "p95_ms", threshold: 800, windowMinutes: 5 });
    expect(posts[0]!.headers.get("idempotency-key")).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(run.out.join("\n")).toContain(`Created alert ${ALERT_ID} on sample`);
    expect(run.err).toEqual([]);
  });

  it("create with a replayed --idempotency-key (200) says it is the original answer, not a new rule, in text and --json", async () => {
    const requests = stub(), rule = ["--metric", "restarts", "--threshold", "3", "--window", "15", "--idempotency-key", "retry-alert-9", "--yes"];
    const first = await remote(["create"], rule), firstRun = capture();
    expect(await deployCommand(first.args, firstRun.io)).toBe(0);
    expect(firstRun.out.join("\n")).toContain(`Created alert ${ALERT_ID} on sample`);
    const removed = await remote(["delete", ALERT_ID], ["--yes"]);
    expect(await deployCommand(removed.args, capture().io)).toBe(0);
    // The same create again: the control plane replays the first answer (200) and makes no rule.
    const again = await remote(["create"], rule), againRun = capture();
    expect(await deployCommand(again.args, againRun.io)).toBe(0);
    const text = againRun.out.join("\n");
    expect(text).not.toContain("Created alert");
    expect(text).toContain("was already used for this rule");
    expect(text).toContain("original answer");
    expect(text).toContain("may since have been deleted");
    expect(text).toContain("omega deploy alerts list");
    const replayed = await remote(["create"], [...rule, "--json"]), jsonRun = capture();
    expect(await deployCommand(replayed.args, jsonRun.io)).toBe(0);
    expect(JSON.parse(jsonRun.out.join("\n"))).toMatchObject({ deployment: { id: ID, name: "sample" }, alert: { id: ALERT_ID }, created: false });
    expect(requests.filter((request) => request.method === "POST")).toHaveLength(3);
  });

  it("create accepts a dash-leading key in the --idempotency-key=<key> form only", async () => {
    const requests = stub(), rule = ["--metric", "restarts", "--threshold", "3", "--window", "15", "--yes"];
    const joined = await remote(["create"], [...rule, "--idempotency-key=--retry-1"]), run = capture();
    expect(await deployCommand(joined.args, run.io)).toBe(0);
    expect(requests.find((request) => request.method === "POST")?.headers.get("idempotency-key")).toBe("--retry-1");
    vi.restoreAllMocks();
    const spaced = stub(), separate = await remote(["create"], [...rule, "--idempotency-key", "--retry-1"]), refused = capture();
    expect(await deployCommand(separate.args, refused.io)).toBe(2);
    expect(refused.err.join("\n")).toContain("--idempotency-key requires a value.");
    expect(spaced).toHaveLength(0);
  });

  it("a create that fails on the server prints the retry hint with the same --idempotency-key", async () => {
    stub((request) => request.method === "POST" ? { status: 500, body: { error: { code: "internal" } } } : undefined);
    const input = await remote(["create"], ["--metric", "restarts", "--threshold", "3", "--window", "15", "--idempotency-key", "retry-alert-5", "--yes"]), run = capture();
    expect(await deployCommand(input.args, run.io)).toBe(1);
    expect(run.err.join("\n")).toContain("To retry without making a second rule, repeat the command with --idempotency-key retry-alert-5.");
  });

  it("create sends every optional rule field and the given --idempotency-key; --json prints the rule", async () => {
    const requests = stub(), run = capture();
    const input = await remote(["create"], ["--metric=error_rate", "--threshold", "0.05", "--window", "60", "--min-calls", "50", "--notify", "sub_ops.pager:main",
      "--idempotency-key", "retry-alert-7", "--yes", "--json"]);
    expect(await deployCommand(input.args, run.io)).toBe(0);
    const post = requests.find((request) => request.method === "POST");
    expect(post?.body).toEqual({ metric: "error_rate", threshold: 0.05, windowMinutes: 60, minCalls: 50, notificationSubscriptionId: "sub_ops.pager:main" });
    expect(post?.headers.get("idempotency-key")).toBe("retry-alert-7");
    expect(JSON.parse(run.out.join("\n"))).toEqual({ deployment: { id: ID, name: "sample" }, alert: {
      id: ALERT_ID, metric: "error_rate", threshold: 0.05, windowMinutes: 60, minCalls: 50, notificationSubscriptionId: "sub_ops.pager:main" }, created: true, idempotencyKey: "retry-alert-7" });
  });

  it("create without --yes is refused before any request", async () => {
    const requests = stub(), input = await remote(["create"], ["--metric", "restarts", "--threshold", "3", "--window", "15"]), run = capture();
    expect(await deployCommand(input.args, run.io)).toBe(2);
    expect(run.err.join("\n")).toContain("Repeat with --yes to confirm.");
    expect(requests).toHaveLength(0);
  });

  it("create validates every rule flag against the contract before any request", async () => {
    const cases: string[][] = [
      ["--threshold", "3", "--window", "15"],
      ["--metric", "restarts", "--window", "15"],
      ["--metric", "restarts", "--threshold", "3"],
      ["--metric", "cpu", "--threshold", "3", "--window", "15"],
      ["--metric", "error_rate", "--threshold", "0", "--window", "15"],
      ["--metric", "error_rate", "--threshold", "1.5", "--window", "15"],
      ["--metric", "error_rate", "--threshold", "5%", "--window", "15"],
      ["--metric", "p95_ms", "--threshold", "12.5", "--window", "15"],
      ["--metric", "p95_ms", "--threshold", "600001", "--window", "15"],
      ["--metric", "restarts", "--threshold", "0", "--window", "15"],
      ["--metric", "restarts", "--threshold", "3", "--window", "10"],
      ["--metric", "restarts", "--threshold", "3", "--window", "15", "--min-calls", "0"],
      ["--metric", "restarts", "--threshold", "3", "--window", "15", "--min-calls", "100001"],
      ["--metric", "restarts", "--threshold", "3", "--window", "15", "--notify", "has space"],
      ["--metric", "restarts", "--threshold", "3", "--window", "15", "--idempotency-key", " padded"],
      ["--metric", "restarts", "--threshold", "3", "--window", "15", "--metric", "p95_ms"]
    ];
    for (const flags of cases) {
      const requests = stub(), input = await remote(["create"], [...flags, "--yes"]), run = capture();
      expect(await deployCommand(input.args, run.io), flags.join(" ")).toBe(2);
      expect(requests, flags.join(" ")).toHaveLength(0);
      vi.restoreAllMocks();
    }
  });

  it("create explains a refusal for the ten-rule limit", async () => {
    stub((request) => request.method === "POST" ? { status: 409, body: { error: { code: "limit_reached" } } } : undefined);
    const input = await remote(["create"], ["--metric", "restarts", "--threshold", "3", "--window", "15", "--yes"]), run = capture();
    expect(await deployCommand(input.args, run.io)).toBe(1);
    expect(run.err.join("\n")).toContain("ten alert rules");
  });

  it("delete sends ONE DELETE of the alert and confirms it", async () => {
    const requests = stub(), input = await remote(["delete", ALERT_ID], ["--yes"]), run = capture();
    expect(await deployCommand(input.args, run.io)).toBe(0);
    const deletes = requests.filter((request) => request.method === "DELETE");
    expect(deletes).toHaveLength(1);
    expect(deletes[0]!.url.pathname).toBe(`/omega/workspace/deployments/${ID}/alerts/${ALERT_ID}`);
    expect(run.out.join("\n")).toContain(`Deleted alert ${ALERT_ID}`);
  });

  it("delete takes the alert id after the options too, and --json prints the deleted id", async () => {
    stub(); const input = await remote(["delete"], ["--yes", "--json", ALERT_ID]), run = capture();
    expect(await deployCommand(input.args, run.io)).toBe(0);
    expect(JSON.parse(run.out.join("\n"))).toEqual({ deployment: { id: ID, name: "sample" }, deleted: ALERT_ID });
  });

  it("delete of a missing alert exits 1", async () => {
    stub((request) => request.method === "DELETE" ? { status: 404, body: { error: { code: "not_found" } } } : undefined);
    const input = await remote(["delete", ALERT_ID], ["--yes"]), run = capture();
    expect(await deployCommand(input.args, run.io)).toBe(1);
    expect(run.err.join("\n")).toContain("No alert");
  });

  it("delete without --yes, without an alert id or with a malformed one is refused before any request", async () => {
    for (const command of [["delete", ALERT_ID], ["delete"], ["delete", "alert-1"]]) {
      const missingYes = command.length === 2 && command[1] === ALERT_ID;
      const requests = stub(), input = await remote(command, missingYes ? [] : ["--yes"]), run = capture();
      const code = await deployCommand(input.args, run.io);
      if (missingYes) {
        expect(code, command.join(" ")).toBe(2);
        expect(run.err.join("\n"), command.join(" ")).toContain("Repeat with --yes to confirm.");
      } else {
        expect(code, command.join(" ")).toBe(2);
      }
      expect(requests, command.join(" ")).toHaveLength(0);
      vi.restoreAllMocks();
    }
  });

  it("targets shows the channel and a safe label, never a credential a target carries", async () => {
    const secretUrl = "https://user:hunter2-password@hooks.example.invalid/services/T000/B000/XXXXXXXXXXXXXXXXXXXXXXXX";
    const longToken = "xo" + "xb-" + "FAKE".repeat(6);
    stub((request) => request.url.pathname.endsWith("/notification-targets") ? { body: { schemaVersion: VERSION, targets: [
      { id: "sub_ops.pager:main", name: "Ops pager", channel: "slack" },
      { id: "sub-2", name: `Webhook ${secretUrl}`, channel: "webhook" },
      { id: "sub-3", name: `bot token=${longToken}`, channel: "slack" }
    ] } } : undefined);
    for (const json of [false, true]) {
      const input = await remote(["targets"], json ? ["--json"] : []), run = capture();
      expect(await deployCommand(input.args, run.io)).toBe(0);
      const text = run.out.join("\n");
      expect(text).toContain("Ops pager");
      expect(text).toContain("slack");
      expect(text).toContain("webhook");
      expect(text).toContain("sub-2");
      expect(text).toContain("hooks.example.invalid");
      expect(text).not.toContain("hunter2");
      expect(text).not.toContain("XXXXXXXXXXXXXXXXXXXXXXXX");
      expect(text).not.toContain(longToken);
      expect(text).not.toContain(input.token);
      if (json) expect((JSON.parse(text) as { targets: unknown[] }).targets).toHaveLength(3);
    }
  });

  // Label shapes the first safeLabel missed. Token-shaped fixtures are built from parts so no secret-like literal is committed.
  const LABEL_DIGITS = Array.from({ length: 26 }, (_, index) => String(index % 10)).join(""), LABEL_PATH = ["T", "FAKE", "ONE"].join("-"), LABEL_LETTERS = "fake".repeat(7);
  const LABEL_SHAPES: ReadonlyArray<{ name: string; label: string; hidden: readonly string[]; shown: readonly string[] }> = [
    { name: "scheme-less webhook url", label: `hooks.example.invalid/services/${LABEL_PATH}/${LABEL_LETTERS}`, hidden: [LABEL_PATH, LABEL_LETTERS, "/services"], shown: ["hooks.example.invalid"] },
    { name: "scheme-less url with credentials", label: `user:pw-fake@hooks.example.invalid/x/${LABEL_PATH}?k=v`, hidden: ["pw-fake", "user:", LABEL_PATH, "k=v"], shown: ["hooks.example.invalid"] },
    { name: "letters-only run", label: `bot ${LABEL_LETTERS}`, hidden: [LABEL_LETTERS], shown: ["bot"] },
    { name: "digits-only run", label: `bot ${LABEL_DIGITS}`, hidden: [LABEL_DIGITS], shown: ["bot"] },
    { name: "mixed run", label: `bot ${"fake1".repeat(6)}`, hidden: ["fake1".repeat(6)], shown: ["bot"] },
    { name: "xoxb token", label: `bot ${"xo" + "xb-"}${"7".repeat(3)}-${"FAKE".repeat(4)}`, hidden: ["xo" + "xb", "FAKEFAKE"], shown: ["bot"] },
    { name: "xoxp token", label: `bot ${"xo" + "xp-"}${"FAKE-".repeat(4)}`, hidden: ["xo" + "xp", "FAKE-FAKE"], shown: ["bot"] },
    { name: "ghp token", label: `bot ${"gh" + "p_"}${"fake".repeat(3)}`, hidden: ["gh" + "p_", "fakefake"], shown: ["bot"] },
    { name: "sk token", label: `bot ${"s" + "k-"}${"fake-".repeat(4)}`, hidden: ["s" + "k-", "fake-fake"], shown: ["bot"] },
    { name: "github_pat token", label: `bot ${"github" + "_pat_"}${"fake".repeat(3)}`, hidden: ["github" + "_pat_", "fakefake"], shown: ["bot"] },
    { name: "scheme-less credentials without a path", label: `user:pw-fake@hooks.example.invalid`, hidden: ["pw-fake", "user:"], shown: ["hooks.example.invalid"] },
    { name: "scheme-less credentials with a port", label: `user:pw-fake@hooks.example.invalid:8443/x/${LABEL_PATH}`, hidden: ["pw-fake", "user:", LABEL_PATH], shown: ["hooks.example.invalid"] },
    { name: "IPv4 host with credentials", label: `user:pw-fake@192.0.2.10`, hidden: ["pw-fake", "user:"], shown: ["192.0.2.10"] },
    { name: "control character inside a token", label: `bot ${"gh" + "p_"}${"fake".repeat(2)}\u001b${"fake"}`, hidden: ["gh" + "p_", "fakefake"], shown: ["bot"] },
    { name: "control character inside a url host", label: `hooks.example.inv\u0007alid/x/${LABEL_PATH}`, hidden: [LABEL_PATH], shown: ["hooks.example.invalid"] },
    { name: "plain names", label: "Ops pager #ops-alerts slack ops.example.com", hidden: [], shown: ["Ops pager #ops-alerts slack ops.example.com"] }
  ];

  it("safeLabel masks each label shape directly", () => {
    for (const shape of LABEL_SHAPES) {
      const out = safeLabel(shape.label);
      for (const part of shape.hidden) expect(out, shape.name).not.toContain(part);
      for (const part of shape.shown) expect(out, shape.name).toContain(part);
    }
    expect(safeLabel("Ops pager")).toBe("Ops pager");
    expect(safeLabel("ops.example.com")).toBe("ops.example.com");
  });

  it("targets masks each label shape in text and --json", async () => {
    stub((request) => request.url.pathname.endsWith("/notification-targets") ? { body: { schemaVersion: VERSION, targets:
      LABEL_SHAPES.map((shape, index) => ({ id: `sub-${index}`, name: shape.label, channel: "slack" })) } } : undefined);
    for (const json of [false, true]) {
      const input = await remote(["targets"], json ? ["--json"] : []), run = capture();
      expect(await deployCommand(input.args, run.io)).toBe(0);
      const text = run.out.join("\n");
      for (const shape of LABEL_SHAPES) {
        for (const part of shape.hidden) expect(text, `${shape.name} ${json ? "json" : "text"}`).not.toContain(part);
        for (const part of shape.shown) expect(text, `${shape.name} ${json ? "json" : "text"}`).toContain(part);
      }
      expect(text).not.toContain(input.token);
    }
  });

  it("an unknown alerts command or option is refused before any request", async () => {
    for (const command of [["mute"], ["list", "--metric", "restarts"], ["targets", "--yes"]]) {
      const requests = stub(), input = await remote(command), run = capture();
      expect(await deployCommand(input.args, run.io), command.join(" ")).toBe(2);
      expect(requests, command.join(" ")).toHaveLength(0);
      vi.restoreAllMocks();
    }
  });

  it("a malformed connection option or a missing --name exits 2 before any request", async () => {
    const timeout = await remote(["list"], ["--timeout", "abc"]);
    const unnamed = await remote(["list"]), withoutName = unnamed.args.filter((arg, index, all) => arg !== "--name" && all[index - 1] !== "--name");
    for (const args of [timeout.args, withoutName]) {
      const requests = stub(), run = capture();
      expect(await deployCommand(args, run.io), args.join(" ")).toBe(2);
      expect(requests, args.join(" ")).toHaveLength(0);
      vi.restoreAllMocks();
    }
  });
});
