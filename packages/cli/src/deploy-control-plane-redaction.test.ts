import { createHash, randomUUID } from "node:crypto";
import { cp, lstat, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deployCommand } from "./deploy-command.js";

const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));
const BASE = "https://deploy.example:8443/omega";
const HOST_KEY = `origin-v1-${createHash("sha256").update(new URL(BASE).origin).digest("hex")}`;
// Runtime-only synthetic needles: neither test titles nor failure source frames contain their values.
const CONTROL_TOKEN = ["synthetic", "control", randomUUID()].join("-");
const ACCESS_TOKEN = ["synthetic", "access", randomUUID()].join("-");
const TOKENS = { control: CONTROL_TOKEN, access: ACCESS_TOKEN };
const DELETION_FACTS = { id: "op_1", kind: "delete", status: "failed", idempotencyKey: "delete-case-1" };
const BENIGN_DELETION = { ...DELETION_FACTS, error: "Deletion could not finish.", errorCode: "DELETE_BLOCKED" };
const roots: string[] = [];

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-cp-redaction-")));
  roots.push(root);
  const project = path.join(root, "project");
  await cp(FIXTURE, project, { recursive: true });
  const credential = path.join(root, "cp.token");
  await writeFile(credential, CONTROL_TOKEN, { mode: 0o600 });
  const tokenFile = path.join(project, ".omega", "deploy", "control-plane", HOST_KEY, "serve-fixture", "dep_1", "token");
  const out: string[] = [], err: string[] = [];
  return {
    out, err, tokenFile,
    // Exercise the real deployControlPlaneCommand via ordinary deploy --json, including its error sink.
    run: () => deployCommand([
      "--project", project, "--control-plane", BASE, "--token-file", credential, "--json"
    ], { print: (line) => { out.push(line); }, printError: (line) => { err.push(line); }, env: {} })
  };
}

type Deletion = typeof BENIGN_DELETION;

function response(status: "queued" | "live", deletion: Deletion | null, create: boolean): Response {
  return new Response(JSON.stringify({
    id: "dep_1", name: "serve-fixture", revision: 1, status,
    // Keep legacy diagnostic/endpoint strings empty so only the new deletion fields can echo a needle.
    url: null, studioUrl: null, message: null,
    ...(status === "live" ? { deletion } : {}),
    ...(create ? { accessToken: ACCESS_TOKEN } : {})
  }), { status: create ? 201 : 200, headers: { "content-type": "application/json" } });
}

function publicObject(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("PUBLIC_OBJECT_REQUIRED");
  return value as Record<string, unknown>;
}

function printedView(out: string[]): Record<string, unknown> {
  expect(out.length === 1, "JSON_RECORD_COUNT").toBe(true);
  let value: unknown;
  // JSON syntax errors may quote their input; never let those diagnostics print a response needle.
  try { value = JSON.parse(out[0]!); } catch { throw new Error("INVALID_JSON_OUTPUT"); }
  return publicObject(value);
}

async function exercise(poll: boolean, deletion: Deletion | null): Promise<Record<string, unknown>> {
  const f = await fixture();
  const requests: Array<{ route: boolean; authorized: boolean }> = [];
  let savedBeforePoll = false;
  vi.useFakeTimers();
  // The only transport seam is fetch. No server/socket, production-module mock or network fallback.
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const index = requests.length;
    const create = index === 0;
    const route = typeof input === "string" && input === `${BASE}/workspace/deployments${create ? "" : "/dep_1"}` &&
      init?.method === (create ? "POST" : "GET") && (create || (poll && index === 1));
    requests.push({ route, authorized: new Headers(init?.headers).get("authorization") === `Bearer ${CONTROL_TOKEN}` });
    if (!route) throw new Error("UNEXPECTED_FETCH");
    if (!create) {
      savedBeforePoll = await readFile(f.tokenFile, "utf8").then((value) => value === `${ACCESS_TOKEN}\n`, () => false);
    }
    return response(create && poll ? "queued" : "live", deletion, create);
  });
  const result = f.run();
  await vi.runAllTimersAsync();
  const exitCode = await result;

  // Soft, boolean-only assertions check BOTH streams and BOTH credentials even on the expected RED.
  for (const needle of Object.values(TOKENS)) {
    expect.soft(f.out.join("\n").includes(needle), "STDOUT_SECRET_ECHO_PRESENT").toBe(false);
    expect.soft(f.err.join("\n").includes(needle), "STDERR_SECRET_ECHO_PRESENT").toBe(false);
  }
  expect(exitCode === 0, "DEPLOY_EXIT_CHANGED").toBe(true);
  expect(f.err.length === 0, "UNEXPECTED_STDERR").toBe(true);
  expect(requests.length === (poll ? 2 : 1), "REQUEST_COUNT_CHANGED").toBe(true);
  expect(requests.every((request) => request.route), "REQUEST_ROUTE_CHANGED").toBe(true);
  expect(requests.every((request) => request.authorized), "CONTROL_AUTHORIZATION_CHANGED").toBe(true);
  if (poll) expect(savedBeforePoll, "CREATE_TOKEN_NOT_SAVED_BEFORE_GET").toBe(true);
  const saved = await readFile(f.tokenFile, "utf8").then((value) => value === `${ACCESS_TOKEN}\n`, () => false);
  expect(saved, "CREATE_TOKEN_NOT_PERSISTED").toBe(true);
  const stat = await lstat(f.tokenFile);
  expect(stat.isFile() && (stat.mode & 0o777) === 0o600, "CREATE_TOKEN_PERMISSIONS_CHANGED").toBe(true);

  const view = printedView(f.out);
  const facts = { id: "dep_1", name: "serve-fixture", revision: 1, status: "live", url: null,
    studioUrl: null, message: null, displayStatus: "live-without-endpoint", tokenFile: f.tokenFile };
  expect(Object.entries(facts).every(([key, value]) => view[key] === value), "DEPLOYMENT_FACTS_CHANGED").toBe(true);
  expect(Object.hasOwn(view, "accessToken"), "CREATE_TOKEN_FIELD_PRINTED").toBe(false);
  if (deletion === null) {
    expect(view.deletion === null, "HEALTHY_DELETION_CHANGED").toBe(true);
  } else {
    const actual = publicObject(view.deletion);
    expect(Object.entries(DELETION_FACTS).every(([key, value]) => actual[key] === value), "DELETION_FACTS_REMOVED_OR_CHANGED").toBe(true);
  }
  return view;
}

// Fixed case IDs only; parameter rows never carry credentials or runtime needles.
const ECHO_CASES = [
  { id: "DR01", poll: false, token: "control", field: "error" },
  { id: "DR02", poll: false, token: "control", field: "errorCode" },
  { id: "DR03", poll: false, token: "access", field: "error" },
  { id: "DR04", poll: false, token: "access", field: "errorCode" },
  { id: "DR05", poll: true, token: "control", field: "error" },
  { id: "DR06", poll: true, token: "control", field: "errorCode" },
  { id: "DR07", poll: true, token: "access", field: "error" },
  { id: "DR08", poll: true, token: "access", field: "errorCode" }
] as const;

describe("DR00", () => {
  it.each(ECHO_CASES)("$id", async ({ poll, token, field }) => {
    const needle = TOKENS[token];
    const deletion = { ...BENIGN_DELETION, [field]: `remote note [${needle}]` };
    expect(deletion[field].includes(needle), "ECHO_FIXTURE_NOT_ARMED").toBe(true);
    await exercise(poll, deletion);
  });

  for (const row of [
    { benignId: "DR09", healthyId: "DR11", poll: false },
    { benignId: "DR10", healthyId: "DR12", poll: true }
  ]) {
    it(row.benignId, async () => {
      const view = await exercise(row.poll, BENIGN_DELETION);
      const deletion = publicObject(view.deletion);
      expect(deletion.error === BENIGN_DELETION.error, "SAFE_DELETION_ERROR_REMOVED_OR_CHANGED").toBe(true);
      expect(deletion.errorCode === BENIGN_DELETION.errorCode, "SAFE_DELETION_CODE_REMOVED_OR_CHANGED").toBe(true);
    });

    it(row.healthyId, async () => {
      await exercise(row.poll, null);
    });
  }
});
