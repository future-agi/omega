import { execFile } from "node:child_process";
import { generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createA2AAgentCardJwsSigningInput, type JsonObject } from "@omega/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * Lead ruling 190 (a value given twice is never dropped silently): `omega a2a` refuses a flag given with its alias, and a
 * card URL beside a card file, before any request, with a usage error that names both flags, and exits 2. Every case runs
 * the built CLI (packages/cli/dist/index.js) as its own process, in its own scratch directory with a fresh HOME, OMEGA_HOME
 * and OMEGA_BRAIN_DIR and no other inherited variable but PATH, against a stand-in agent on 127.0.0.1 that records every
 * request. Each run's URLs carry a path of their own (/r<n>/...), so the requests a run made are told apart.
 */

const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const SOURCE = fileURLToPath(new URL("./a2a-command.ts", import.meta.url));
const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const KID = "pub-1";
const publisher = generateKeyPairSync("rsa", { modulusLength: 2048 });

/** Every value flag `omega a2a` reads under a second spelling, as packages/cli/src/a2a-command.ts reads it. */
const PAIRS: ReadonlyArray<readonly [flag: string, alias: string]> = [
  ["--card", "--agent-card"],
  ["--card-file", "--agent-card-file"],
  ["--endpoint", "--url"],
  ["--task-id", "--id"],
  ["--binding", "--mode"],
  ["--config-id", "--push-config-id"],
  ["--config-json", "--push-config-json"],
  ["--callback-url", "--webhook-url"],
  ["--signature-rotation-alert-release-id", "--release-id"],
  ["--signature-rotation-alert-agent-id", "--agent-id"],
  ["--signature-rotation-alert-environment", "--environment"],
  ["--signature-rotation-alert-min-severity", "--min-severity"],
  ["--signature-rotation-alert-cadence", "--cadence"],
  ["--signature-rotation-alert-dispatch-store", "--alert-dispatch-store"]
];
/** Read as `a ?? b` but not one value under two spellings: --dispatched-at falls back to --generated-at, a flag of its own. */
const FALLBACKS = ["--dispatched-at --generated-at"];
/** Parsed in this file for `omega serve`, which no `omega a2a` command reads (a2a-command.test.ts covers its refusal). */
const SERVE_PAIRS = ["--a2a-push-task-id --a2a-push-task"];
/** Flags that take no value: both spellings together are the same as one, so nothing is refused. */
const SWITCH_PAIRS = ["--signature-rotation-alert-dispatch --signature-rotation-alert-send", "--signature-rotation-alert-execute --execute"];

interface Request {
  readonly line: string;
  readonly params?: JsonObject;
}

const agent = {
  origin: "",
  requests: new Map<string, Request[]>(),
  cards: new Map<string, JsonObject>(),
  jwks: { keys: [{ ...(publisher.publicKey.export({ format: "jwk" }) as unknown as JsonObject), kid: KID, alg: "RS256" }] } as JsonObject
};
const server = createServer((request: IncomingMessage, response: ServerResponse) => {
  let body = "";
  request.on("data", (chunk: Buffer) => { body += chunk.toString("utf8"); });
  request.on("end", () => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const run = url.pathname.split("/")[1] ?? "";
    const rpc = request.method === "POST" ? JSON.parse(body || "{}") as { id?: unknown; method?: string; params?: JsonObject } : undefined;
    const seen = agent.requests.get(run) ?? [];
    seen.push({ line: `${request.method} ${url.pathname}${rpc?.method !== undefined ? ` ${rpc.method}` : ""}`, ...(rpc?.params !== undefined ? { params: rpc.params } : {}) });
    agent.requests.set(run, seen);
    if (request.method === "GET") {
      const json = url.pathname.endsWith("/jwks.json") || url.pathname.endsWith("/jwks-2.json") ? agent.jwks : agent.cards.get(run);
      response.writeHead(json === undefined ? 404 : 200, { "content-type": "application/json" }).end(JSON.stringify(json ?? {}));
      return;
    }
    const method = rpc?.method ?? "";
    const result = method === "GetExtendedAgentCard" || method === "agent/authenticatedExtendedCard"
      ? agent.cards.get(run) ?? {}
      : method === "tasks/pushNotificationConfig/list"
        ? [{ taskId: "task-1", pushNotificationConfig: { id: "primary", url: "https://client.example/a2a-push" } }]
        : method === "tasks/pushNotificationConfig/delete"
          ? null
          : method.startsWith("tasks/pushNotificationConfig/")
            ? { taskId: "task-1", pushNotificationConfig: rpc?.params?.pushNotificationConfig ?? { id: "primary", url: "https://client.example/a2a-push" } }
            : method.startsWith("tasks/")
              ? { kind: "task", id: String(rpc?.params?.id ?? "task-1"), contextId: "ctx-1", status: { state: "completed" } }
              : { kind: "message", role: "agent", messageId: "m-2", parts: [{ kind: "text", text: "booked" }] };
    const reply = JSON.stringify({ jsonrpc: "2.0", id: rpc?.id ?? 1, result });
    if (request.headers.accept === "text/event-stream") {
      response.writeHead(200, { "content-type": "text/event-stream" }).end(`data: ${reply}\n\n`);
      return;
    }
    response.writeHead(200, { "content-type": "application/json" }).end(reply);
  });
});

let shared = "";
let pemPath = "";
let runs = 0;

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  agent.origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  shared = await mkdtemp(path.join(tmpdir(), "omega-a2a-alias-"));
  pemPath = path.join(shared, "publisher.pem");
  await writeFile(pemPath, publisher.publicKey.export({ type: "spki", format: "pem" }).toString(), "utf8");
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(shared, { recursive: true, force: true });
});

/** One run: its id, its URLs on the stand-in agent, and its scratch directory (the CLI's cwd, HOME and the rest). */
interface Run {
  readonly id: string;
  readonly dir: string;
  url(name: string): string;
  /** Writes an Agent Card whose service URL is this run's /a2a (or `service`), and serves it at card.json; returns the file. */
  card(options?: { readonly signed?: boolean; readonly service?: string }): Promise<string>;
}

async function prepare(): Promise<Run> {
  runs += 1;
  const id = `r${runs}`;
  const dir = await mkdtemp(path.join(shared, `${id}-`));
  const url = (name: string) => `${agent.origin}/${id}/${name}`;
  return {
    id,
    dir,
    url,
    async card(options = {}) {
      const card: JsonObject = {
        name: "Travel desk", description: "Books trips", url: options.service ?? url("a2a"), version: "1.0.0", protocolVersion: "0.3.0",
        capabilities: {}, defaultInputModes: ["text"], defaultOutputModes: ["text"], skills: []
      };
      const served = options.signed === true ? signed(card) : card;
      agent.cards.set(id, served);
      const file = path.join(dir, "agent-card.json");
      await writeFile(file, JSON.stringify(served), "utf8");
      return file;
    }
  };
}

function signed(card: JsonObject): JsonObject {
  const input = createA2AAgentCardJwsSigningInput(card, { alg: "RS256", kid: KID });
  const signature = cryptoSign("RSA-SHA256", Buffer.from(input, "utf8"), publisher.privateKey).toString("base64url");
  return { ...card, signatures: [{ protected: input.split(".")[0]!, signature }] };
}

interface Outcome {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly requests: readonly string[];
  readonly params: readonly JsonObject[];
}

/** `omega a2a <args>` from the built CLI, in the run's directory, with a fresh HOME, OMEGA_HOME and OMEGA_BRAIN_DIR. */
async function omega(run: Run, args: readonly string[]): Promise<Outcome> {
  const home = path.join(run.dir, "home");
  await mkdir(home, { recursive: true });
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: home,
    OMEGA_HOME: path.join(run.dir, "omega-home"),
    OMEGA_BRAIN_DIR: path.join(run.dir, "brain"),
    TMPDIR: run.dir,
    OMEGA_NO_UPDATE_CHECK: "1",
    NO_COLOR: "1"
  };
  const { code, stdout, stderr } = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    execFile(process.execPath, [CLI, "a2a", ...args], { cwd: run.dir, env, encoding: "utf8", timeout: 90_000 }, (error, out, err) => {
      const failed = error as (Error & { code?: unknown; killed?: boolean }) | null;
      resolve({ code: failed === null ? 0 : failed.killed === true || typeof failed.code !== "number" ? null : failed.code, stdout: out, stderr: err });
    });
  });
  const seen = agent.requests.get(run.id) ?? [];
  return { code, stdout, stderr, requests: seen.map((request) => request.line), params: seen.flatMap((request) => (request.params !== undefined ? [request.params] : [])) };
}

/** Runs each case, two processes at a time. */
async function each<T, R>(items: readonly T[], run: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  await Promise.all([0, 1].map(async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await run(items[index]!);
    }
  }));
  return results;
}

const aliasError = (command: string, flag: string, alias: string) => `A2A ${command} takes ${flag} or its alias ${alias}, not both: one of them would be dropped.\n`;
const cardAndFileError = (command: string, cardFlag: string, fileFlag: string) =>
  `A2A ${command} takes ${cardFlag} or ${fileFlag}, not both: the card in the file would be used, and the one at the URL never fetched.\n`;
const refused = (stderr: string) => ({ code: 2, stdout: "", stderr, requests: [] });
const PAYLOAD = JSON.stringify({ statusUpdate: { taskId: "task-1", contextId: "ctx-1", status: { state: "completed" }, final: true } });

/** Each command that reads the connection flags, with the rest of what it needs. */
const CONNECTION: ReadonlyArray<readonly [name: string, args: () => string[]]> = [
  ["send", () => ["send", "--input", "book a flight"]],
  ["extended-card", () => ["extended-card"]],
  ["auth-profile", () => ["auth-profile"]],
  ["verify-card", () => ["verify-card", "--signature-key", `${KID}=${pemPath}`]],
  ["task get", () => ["task", "get", "task-1"]],
  ["task cancel", () => ["task", "cancel", "task-1"]],
  ["task resubscribe", () => ["task", "resubscribe", "task-1"]],
  ["push set", () => ["push", "set", "task-1", "--callback-url", "https://client.example/a2a-push"]],
  ["push get", () => ["push", "get", "task-1", "--config-id", "primary"]],
  ["push list", () => ["push", "list", "task-1"]],
  ["push delete", () => ["push", "delete", "task-1", "--config-id", "primary"]]
];
/** Each command that reads --task-id and --id (and --config-id and --push-config-id), its task id given by the pair. */
const TASK_ID: ReadonlyArray<readonly [name: string, args: (run: Run) => string[]]> = [
  ["task get", (run) => ["task", "get", "--card", run.url("card.json")]],
  ["task cancel", (run) => ["task", "cancel", "--card", run.url("card.json")]],
  ["task resubscribe", (run) => ["task", "resubscribe", "--card", run.url("card.json")]],
  ["push set", (run) => ["push", "set", "--callback-url", "https://client.example/a2a-push", "--card", run.url("card.json")]],
  ["push get", (run) => ["push", "get", "--card", run.url("card.json")]],
  ["push list", (run) => ["push", "list", "--card", run.url("card.json")]],
  ["push delete", (run) => ["push", "delete", "--card", run.url("card.json")]],
  ["push verify-payload", () => ["push", "verify-payload", "--payload", PAYLOAD, "--allow-unauthenticated"]]
];
/** verify-card with a signed card, its key, and an alert plan written to plan.json. */
const verifyPlan = (run: Run) => ["verify-card", "--card", run.url("card.json"), "--signature-key", `${KID}=${pemPath}`, "--signature-rotation-alert-plan", path.join(run.dir, "plan.json")];

describe.skipIf(!existsSync(CLI))("omega a2a refuses a value given twice under a flag and its alias (lead ruling 190), through the built CLI", { timeout: 600_000 }, () => {
  it("the parser reads exactly these alias pairs: every `valueAfter(flag) ?? valueAfter(alias)` and a2aAliasedFlag pair in a2a-command.ts", async () => {
    const source = await readFile(SOURCE, "utf8");
    const read = new Set<string>();
    for (const match of source.matchAll(/valueAfter\((?:args|commandArgs), "(--[a-z0-9-]+)"\)\s*\?\?\s*valueAfter\((?:args|commandArgs), "(--[a-z0-9-]+)"\)/g)) read.add(`${match[1]} ${match[2]}`);
    for (const match of source.matchAll(/a2aAliasedFlag\((?:args|commandArgs), "(--[a-z0-9-]+)", "(--[a-z0-9-]+)"/g)) read.add(`${match[1]} ${match[2]}`);
    expect([...read].sort()).toEqual([...PAIRS.map(([flag, alias]) => `${flag} ${alias}`), ...FALLBACKS, ...SERVE_PAIRS].sort());
    // The refusal reads one table, A2A_FLAG_ALIASES: it lists each of those pairs.
    const table = source.slice(source.indexOf("const A2A_FLAG_ALIASES"), source.indexOf("];", source.indexOf("const A2A_FLAG_ALIASES")));
    expect([...table.matchAll(/\["(--[a-z0-9-]+)", "(--[a-z0-9-]+)", /g)].map((match) => `${match[1]} ${match[2]}`)).toEqual(PAIRS.map(([flag, alias]) => `${flag} ${alias}`));
    const switches = new Set<string>();
    for (const match of source.matchAll(/hasFlag\((?:args|commandArgs), "(--[a-z0-9-]+)"\)\s*\|\|\s*hasFlag\((?:args|commandArgs), "(--[a-z0-9-]+)"\)/g)) switches.add(`${match[1]} ${match[2]}`);
    for (const match of source.matchAll(/!hasFlag\((?:args|commandArgs), "(--[a-z0-9-]+)"\)\s*&&\s*!hasFlag\((?:args|commandArgs), "(--[a-z0-9-]+)"\)/g)) switches.add(`${match[1]} ${match[2]}`);
    expect([...switches].sort()).toEqual([...SWITCH_PAIRS].sort());
  });

  it("--card with --agent-card, in every command that reads them: exit 2 naming both, nothing sent; each spelling alone fetches the card and sends", async () => {
    const outcomes = await each(CONNECTION, async ([name, args]) => {
      const run = await prepare();
      await run.card();
      return [name, await omega(run, [...args(), "--card", run.url("card.json"), "--agent-card", run.url("other-card.json")])] as const;
    });
    for (const [name, outcome] of outcomes) expect.soft({ name, ...pick(outcome) }).toEqual({ name, ...refused(aliasError(name, "--card", "--agent-card")) });
    const controls = await each(["--card", "--agent-card"], async (flag) => {
      const run = await prepare();
      await run.card();
      return omega(run, ["send", "--input", "book a flight", flag, run.url("card.json"), "--json"]);
    });
    for (const outcome of controls) expect.soft({ code: outcome.code, requests: outcome.requests }).toEqual({ code: 0, requests: [`GET /${idOf(outcome)}/card.json`, `POST /${idOf(outcome)}/a2a message/send`] });
  });

  it("--card-file with --agent-card-file, in every command that reads them: exit 2 naming both, nothing sent; each spelling alone sends to the file's card", async () => {
    const outcomes = await each(CONNECTION, async ([name, args]) => {
      const run = await prepare();
      const file = await run.card();
      return [name, await omega(run, [...args(), "--card-file", file, "--agent-card-file", file])] as const;
    });
    for (const [name, outcome] of outcomes) expect.soft({ name, ...pick(outcome) }).toEqual({ name, ...refused(aliasError(name, "--card-file", "--agent-card-file")) });
    const controls = await each(["--card-file", "--agent-card-file"], async (flag) => {
      const run = await prepare();
      return omega(run, ["send", "--input", "book a flight", flag, await run.card(), "--json"]);
    });
    for (const outcome of controls) expect.soft({ code: outcome.code, requests: outcome.requests }).toEqual({ code: 0, requests: [`POST /${idOf(outcome)}/a2a message/send`] });
  });

  it("--endpoint with --url, in every command that reads them: exit 2 naming both, nothing sent; each spelling alone is where the call goes", async () => {
    const outcomes = await each(CONNECTION, async ([name, args]) => {
      const run = await prepare();
      await run.card();
      return [name, await omega(run, [...args(), "--card", run.url("card.json"), "--endpoint", run.url("a2a"), "--url", run.url("other")])] as const;
    });
    for (const [name, outcome] of outcomes) expect.soft({ name, ...pick(outcome) }).toEqual({ name, ...refused(aliasError(name, "--endpoint", "--url")) });
    const controls = await each(["--endpoint", "--url"], async (flag) => {
      const run = await prepare();
      const file = await run.card({ service: run.url("card-service") });
      return omega(run, ["send", "--input", "book a flight", "--card-file", file, flag, run.url("flag-service"), "--json"]);
    });
    for (const outcome of controls) expect.soft({ code: outcome.code, requests: outcome.requests }).toEqual({ code: 0, requests: [`POST /${idOf(outcome)}/flag-service message/send`] });
  });

  it("a card URL beside a card file, in each spelling and every command that reads them: exit 2 naming both, nothing fetched or sent", async () => {
    const rows: Array<readonly [name: string, args: () => string[], cardFlag: string, fileFlag: string]> = [
      ...(["--card", "--agent-card"] as const).flatMap((cardFlag) => (["--card-file", "--agent-card-file"] as const).map((fileFlag) => [...CONNECTION[0]!, cardFlag, fileFlag] as const)),
      ...CONNECTION.slice(1).map(([name, args]) => [name, args, "--card", "--card-file"] as const)
    ];
    const outcomes = await each(rows, async ([name, args, cardFlag, fileFlag]) => {
      const run = await prepare();
      return [name, cardFlag, fileFlag, await omega(run, [...args(), cardFlag, run.url("card.json"), fileFlag, await run.card()])] as const;
    });
    for (const [name, cardFlag, fileFlag, outcome] of outcomes) {
      expect.soft({ name, ...pick(outcome) }).toEqual({ name, ...refused(cardAndFileError(name, cardFlag, fileFlag)) });
    }
  });

  it("--task-id with --id, in every command that reads them: exit 2 naming both, nothing sent; each spelling alone is the task asked for", async () => {
    const outcomes = await each(TASK_ID, async ([name, args]) => {
      const run = await prepare();
      await run.card();
      return [name, await omega(run, [...args(run), "--task-id", "task-1", "--id", "task-2"])] as const;
    });
    for (const [name, outcome] of outcomes) expect.soft({ name, ...pick(outcome) }).toEqual({ name, ...refused(aliasError(name, "--task-id", "--id")) });
    const controls = await each(["--task-id", "--id"], async (flag) => {
      const run = await prepare();
      await run.card();
      return omega(run, ["task", "get", flag, "task-77", "--card", run.url("card.json"), "--json"]);
    });
    for (const outcome of controls) {
      expect.soft({ code: outcome.code, requests: outcome.requests, id: outcome.params[0]?.id }).toEqual({ code: 0, requests: [`GET /${idOf(outcome)}/card.json`, `POST /${idOf(outcome)}/a2a tasks/get`], id: "task-77" });
    }
    const payloads = await each(["--task-id", "--id"], async (flag) => omega(await prepare(), ["push", "verify-payload", "--payload", PAYLOAD, flag, "task-1", "--allow-unauthenticated", "--json"]));
    for (const outcome of payloads) expect.soft({ code: outcome.code, taskId: (JSON.parse(outcome.stdout) as { report: { taskId?: string } }).report.taskId }).toEqual({ code: 0, taskId: "task-1" });
  });

  it("--binding with --mode in extended-card: exit 2 naming both, nothing sent; each spelling alone picks the binding", async () => {
    const run = await prepare();
    await run.card();
    expect.soft(pick(await omega(run, ["extended-card", "--card", run.url("card.json"), "--binding", "http", "--mode", "json-rpc"]))).toEqual(refused(aliasError("extended-card", "--binding", "--mode")));
    const controls = await each(["--binding", "--mode"], async (flag) => {
      const control = await prepare();
      await control.card();
      return omega(control, ["extended-card", "--card", control.url("card.json"), flag, "http", "--json"]);
    });
    for (const outcome of controls) expect.soft({ code: outcome.code, requests: outcome.requests }).toEqual({ code: 0, requests: [`GET /${idOf(outcome)}/card.json`, `GET /${idOf(outcome)}/a2a/extendedAgentCard`] });
  });

  it("--config-id with --push-config-id, in every push command: exit 2 naming both, nothing sent; each spelling alone is the config asked for", async () => {
    const rows = TASK_ID.filter(([name]) => name.startsWith("push "));
    const outcomes = await each(rows, async ([name, args]) => {
      const run = await prepare();
      await run.card();
      return [name, await omega(run, [...args(run), "--task-id", "task-1", "--config-id", "primary", "--push-config-id", "backup"])] as const;
    });
    for (const [name, outcome] of outcomes) expect.soft({ name, ...pick(outcome) }).toEqual({ name, ...refused(aliasError(name, "--config-id", "--push-config-id")) });
    const controls = await each(["--config-id", "--push-config-id"], async (flag) => {
      const run = await prepare();
      await run.card();
      return omega(run, ["push", "get", "task-1", flag, "backup", "--card", run.url("card.json"), "--json"]);
    });
    for (const outcome of controls) {
      expect.soft({ code: outcome.code, params: outcome.params }).toEqual({ code: 0, params: [{ id: "task-1", pushNotificationConfigId: "backup" }] });
    }
  });

  it("--config-json with --push-config-json and --callback-url with --webhook-url in push set: exit 2 naming both, nothing sent; each spelling alone is the config set", async () => {
    const config = (hook: string) => JSON.stringify({ url: `https://client.example/${hook}` });
    const doubled = [
      ["--config-json", "--push-config-json", [config("hook-a")], [config("hook-b")]],
      ["--callback-url", "--webhook-url", ["https://client.example/hook-a"], ["https://client.example/hook-b"]]
    ] as const;
    const outcomes = await each(doubled, async ([flag, alias, first, second]) => {
      const run = await prepare();
      await run.card();
      return [flag, alias, await omega(run, ["push", "set", "task-1", flag, ...first, alias, ...second, "--card", run.url("card.json")])] as const;
    });
    for (const [flag, alias, outcome] of outcomes) expect.soft(pick(outcome)).toEqual(refused(aliasError("push set", flag, alias)));
    const singles = [["--config-json", config("hook-c")], ["--push-config-json", config("hook-c")], ["--callback-url", "https://client.example/hook-c"], ["--webhook-url", "https://client.example/hook-c"]] as const;
    const controls = await each(singles, async ([flag, value]) => {
      const run = await prepare();
      await run.card();
      return omega(run, ["push", "set", "task-1", flag, value, "--card", run.url("card.json"), "--json"]);
    });
    for (const outcome of controls) {
      expect.soft({ code: outcome.code, url: (outcome.params[0]?.pushNotificationConfig as JsonObject | undefined)?.url }).toEqual({ code: 0, url: "https://client.example/hook-c" });
    }
  });

  it("each verify-card --signature-rotation-alert-* flag with its short alias: exit 2 naming both, nothing fetched; each spelling alone reaches the alert plan", async () => {
    const rows = [
      ["--signature-rotation-alert-release-id", "--release-id", "rel-1", "rel-2"],
      ["--signature-rotation-alert-agent-id", "--agent-id", "agent-1", "agent-2"],
      ["--signature-rotation-alert-environment", "--environment", "staging", "production"],
      ["--signature-rotation-alert-min-severity", "--min-severity", "critical", "info"],
      ["--signature-rotation-alert-cadence", "--cadence", "daily", "weekly"],
      ["--signature-rotation-alert-dispatch-store", "--alert-dispatch-store", "store-1.json", "store-2.json"]
    ] as const;
    const outcomes = await each(rows, async ([flag, alias, first, second]) => {
      const run = await prepare();
      await run.card({ signed: true });
      return [flag, alias, await omega(run, [...verifyPlan(run), "--signature-rotation-alert-dispatch", flag, first, alias, second])] as const;
    });
    for (const [flag, alias, outcome] of outcomes) expect.soft({ flag, ...pick(outcome) }).toEqual({ flag, ...refused(aliasError("verify-card", flag, alias)) });
    const singles = rows.slice(0, 5).flatMap(([flag, alias, value]) => [[flag, value], [alias, value]] as const);
    const controls = await each(singles, async ([flag, value]) => {
      const run = await prepare();
      await run.card({ signed: true });
      const outcome = await omega(run, [...verifyPlan(run), flag, value, "--json"]);
      return { flag, code: outcome.code, plan: JSON.parse(await readFile(path.join(run.dir, "plan.json"), "utf8")) as JsonObject };
    });
    const field = (plan: JsonObject, flag: string) =>
      flag.endsWith("release-id") ? plan.releaseId
        : flag.endsWith("agent-id") ? plan.agentId
          : flag.endsWith("environment") ? plan.environment
            : flag.endsWith("min-severity") ? (plan.sinks as JsonObject[])[0]?.minSeverity
              : plan.cadence;
    for (const control of controls) {
      const value = singles.find(([flag]) => flag === control.flag)![1];
      expect.soft({ flag: control.flag, code: control.code, value: field(control.plan, control.flag) }).toEqual({ flag: control.flag, code: 0, value });
    }
    const stores = await each(["--signature-rotation-alert-dispatch-store", "--alert-dispatch-store"], async (flag) => {
      const run = await prepare();
      await run.card({ signed: true });
      const store = path.join(run.dir, "dispatches.json");
      return { store, outcome: await omega(run, [...verifyPlan(run), "--signature-rotation-alert-dispatch", flag, store]) };
    });
    for (const { store, outcome } of stores) expect.soft({ code: outcome.code, line: outcome.stdout.includes(`Alert dispatch store: ${store}\n`) }).toEqual({ code: 0, line: true });
  });

  it("each command alias (authenticated-card, security, signature, tasks, push-notifications, push receive and verify) refuses as the command it stands for: exit 2 naming it and both flags, nothing sent", async () => {
    const card = (run: Run) => ["--card", run.url("card.json"), "--agent-card", run.url("other-card.json")];
    const rows: ReadonlyArray<readonly [name: string, args: (run: Run) => string[], flag: string, alias: string]> = [
      ["extended-card", (run) => ["authenticated-card", ...card(run)], "--card", "--agent-card"],
      ["auth-profile", (run) => ["security", ...card(run)], "--card", "--agent-card"],
      ["verify-card", (run) => ["signature", "--signature-key", `${KID}=${pemPath}`, ...card(run)], "--card", "--agent-card"],
      ["task get", (run) => ["tasks", "get", "task-1", ...card(run)], "--card", "--agent-card"],
      ["push list", (run) => ["push-notifications", "list", "task-1", ...card(run)], "--card", "--agent-card"],
      ["push verify-payload", () => ["push", "receive", "--payload", PAYLOAD, "--allow-unauthenticated", "--task-id", "task-1", "--id", "task-2"], "--task-id", "--id"],
      ["push verify-payload", () => ["push", "verify", "--payload", PAYLOAD, "--allow-unauthenticated", "--task-id", "task-1", "--config-id", "primary", "--push-config-id", "backup"], "--config-id", "--push-config-id"],
      ["push verify-payload", () => ["push-notifications", "verify-payload", "--payload", PAYLOAD, "--allow-unauthenticated", "--task-id", "task-1", "--id", "task-2"], "--task-id", "--id"]
    ];
    const outcomes = await each(rows, async ([name, args, flag, alias]) => {
      const run = await prepare();
      await run.card({ signed: true });
      return [args(run).slice(0, 2).join(" "), name, flag, alias, await omega(run, args(run))] as const;
    });
    for (const [given, name, flag, alias, outcome] of outcomes) expect.soft({ given, ...pick(outcome) }).toEqual({ given, ...refused(aliasError(name, flag, alias)) });
  });

  it("flags with no value, and --signature-trust-provider beside --signature-jwks-url, are not refused: giving both is the same as one, and both key sets are used", async () => {
    const run = await prepare();
    await run.card({ signed: true });
    const switches = await omega(run, [...verifyPlan(run), "--signature-rotation-alert-dispatch", "--signature-rotation-alert-send", "--signature-rotation-alert-execute", "--execute", "--json"]);
    expect({ code: switches.code, stderr: switches.stderr }).toEqual({ code: 0, stderr: "" });
    const keySets = await prepare();
    await keySets.card({ signed: true });
    const outcome = await omega(keySets, ["verify-card", "--card", keySets.url("card.json"), "--signature-jwks-url", `one=${keySets.url("jwks.json")}`, "--signature-trust-provider", `two=${keySets.url("jwks-2.json")}`, "--json"]);
    const report = (JSON.parse(outcome.stdout) as { signature: { ok: boolean; trustProvider?: { providerCount: number } } }).signature;
    expect.soft({ code: outcome.code, ok: report.ok, providers: report.trustProvider?.providerCount }).toEqual({ code: 0, ok: true, providers: 2 });
    expect([...outcome.requests].sort()).toEqual([`GET /${keySets.id}/card.json`, `GET /${keySets.id}/jwks-2.json`, `GET /${keySets.id}/jwks.json`]);
    // A command refuses only a pair it reads: send reads neither --binding nor --mode, nor verify-card's alert flags.
    const unread = await prepare();
    await unread.card();
    const sent = await omega(unread, ["send", "--input", "book a flight", "--card", unread.url("card.json"), "--binding", "http", "--mode", "json-rpc", "--release-id", "rel-1", "--signature-rotation-alert-release-id", "rel-2", "--json"]);
    expect({ code: sent.code, requests: sent.requests }).toEqual({ code: 0, requests: [`GET /${unread.id}/card.json`, `POST /${unread.id}/a2a message/send`] });
  });

  it("the help, the CLI reference and A2A options name every alias and say that giving both exits 2", async () => {
    const run = await prepare();
    const help = await omega(run, ["--help"]);
    expect(help.code).toBe(0);
    const text = help.stdout.replace(/\s+/g, " ");
    expect(text).toContain("Some flags have an alias, a second spelling of the same flag:");
    for (const [flag, alias] of PAIRS) expect.soft(text).toContain(`${flag} and ${alias}`);
    expect(text).toContain("A flag given with its alias, or --card (or --agent-card) beside --card-file (or --agent-card-file), would drop one of the two values, so it is a usage error that names both: the command exits 2 before any request.");
    expect(text).toContain("--signature-trust-provider and --signature-jwks-url repeat and add up");
    const options = await readFile(path.join(REPO, "docs/public-docs/integrations/protocols/a2a-options.md"), "utf8");
    for (const [flag, alias] of PAIRS) expect.soft(options).toContain(`| \`${flag}\` | \`${alias}\` |`);
    expect(options).toContain("A flag given with its alias, or a card URL beside a card file, would drop one of the two values. So the command exits 2 before any request, with a usage error that names both flags:");
    const reference = (JSON.parse(await readFile(path.join(REPO, "scripts/docs/cli-reference-docs/a2a.json"), "utf8")) as { flags: Record<string, string> }).flags;
    expect(reference["--card"]).toContain("`--agent-card` is the same flag. Giving both, or either beside `--card-file`, is a usage error (exit 2).");
    expect(reference["--card-file"]).toContain("`--agent-card-file` is the same flag. Giving both, or either beside `--card`, is a usage error (exit 2).");
    for (const [flag, alias] of [["--endpoint", "--url"], ["--task-id", "--id"], ["--binding", "--mode"], ["--config-id", "--push-config-id"], ["--callback-url", "--webhook-url"]] as const) {
      expect(reference[flag]).toContain(`\`${alias}\` is the same flag, and giving both is a usage error (exit 2).`);
    }
  });
});

function pick(outcome: Outcome): { code: number | null; stdout: string; stderr: string; requests: readonly string[] } {
  return { code: outcome.code, stdout: outcome.stdout, stderr: outcome.stderr, requests: outcome.requests };
}

/** The run id a control's first request carries. */
function idOf(outcome: Outcome): string {
  return outcome.requests[0]?.split(" ")[1]?.split("/")[1] ?? "";
}
