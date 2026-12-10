import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deployCommand } from "./deploy-command.js";
import { ownField } from "./own-fields.js";

// Synthetic runtime needles, fake fetch only: no network, Docker, real credentials or local project.
// Fixed case IDs/messages and boolean assertions keep response values out of failure diagnostics.
const CONTROL_TOKEN = `c-${randomUUID().slice(0, 8)}`;
const ACCESS_TOKEN = `a-${randomUUID().slice(0, 8)}`;
const NAME = `${CONTROL_TOKEN}-${ACCESS_TOKEN}`;
const MASKED_NAME = "[redacted]-[redacted]";
const ECHO = `before ${CONTROL_TOKEN} / ${ACCESS_TOKEN} after`;
const MASKED = "before [redacted] / [redacted] after";
const BASE = "https://deploy.example/omega";
const COLLECTION = `${BASE}/workspace/deployments`;
const ENDPOINT = `${COLLECTION}/dep-output`;
const IDENTITY = { id: "dep-output", name: NAME };
const HEALTH = { health: { status: "ok", httpStatus: 200, revision: 7, checkedAt: "2026-11-03T00:00:00Z" }, liveRevision: 7 };
const MODES = [{ mode: "text", json: false }, { mode: "JSON", json: true }];
const roots: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function capture() {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env: {} } };
}
function concealed(run: ReturnType<typeof capture>, extra: readonly string[] = []): void {
  for (const needle of [CONTROL_TOKEN, ACCESS_TOKEN, ...extra]) {
    expect.soft(!run.out.join("\n").includes(needle), "STDOUT_CREDENTIAL_ABSENT").toBe(true);
    expect.soft(!run.err.join("\n").includes(needle), "STDERR_CREDENTIAL_ABSENT").toBe(true);
  }
}
function marked(lines: readonly string[]): void {
  expect(lines.join("\n").includes("[redacted]"), "REPLACEMENT_VISIBLE").toBe(true);
}
function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}
function parseOutput(lines: readonly string[]): unknown {
  expect(lines.length === 1, "ONE_JSON_RESULT").toBe(true);
  try { return JSON.parse(lines.join("\n")) as unknown; }
  catch { throw new Error("INVALID_FIXTURE_OUTPUT_JSON"); }
}
function field(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" ? ownField(value, key) : undefined;
}
function view() {
  return {
    ...IDENTITY, revision: 7, status: "live", liveRevision: 7,
    url: `https://served.example/${CONTROL_TOKEN}/${ACCESS_TOKEN}`,
    studioUrl: `https://studio.example/${CONTROL_TOKEN}/${ACCESS_TOKEN}`,
    message: ECHO, urlReach: "network", urlNote: ECHO, deletion: null,
    observe: {
      projectName: ECHO, projectId: "project-7", captureContent: false,
      link: "failing", linkError: { code: ECHO, message: ECHO }, alertsDeferred: { reason: ECHO }
    }
  };
}
async function fixture(token = CONTROL_TOKEN) {
  const root = await mkdtemp(path.join(tmpdir(), "omega-remote-redaction-"));
  roots.push(root);
  const credential = path.join(root, "control.token");
  await writeFile(credential, token, { mode: 0o600 });
  return {
    ...capture(),
    args: (action: "status" | "teardown", json: boolean, name = NAME) => [
      action, "--project", root, "--control-plane", BASE, "--token-file", credential, "--name", name,
      ...(action === "teardown" ? ["--yes"] : []), ...(json ? ["--json"] : [])
    ]
  };
}
function statusTransport(detail: unknown, probe: unknown = HEALTH, listing: unknown = { deployments: [IDENTITY] }) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    if (ownField(init ?? {}, "method") !== "GET") throw new Error("UNEXPECTED_FIXTURE_METHOD");
    if (String(input) === COLLECTION) return response(listing);
    if (String(input) === ENDPOINT) return response(detail);
    if (String(input) === `${ENDPOINT}/health`) return response(probe);
    throw new Error("UNEXPECTED_FIXTURE_ROUTE");
  });
}
function statusFacts(value: unknown): void {
  expect(field(value, "id") === "dep-output" && field(value, "revision") === 7, "R08_DEPLOYMENT_FACTS").toBe(true);
  expect(field(value, "status") === "live" && field(value, "liveRevision") === 7, "R08_LIVE_FACTS").toBe(true);
  expect(field(value, "name") === MASKED_NAME, "R08_MASKED_IDENTITY").toBe(true);
  expect(field(value, "message") === MASKED && field(value, "urlNote") === MASKED, "R08_MASKED_NOTES").toBe(true);
  expect(field(value, "url") === "https://served.example/[redacted]/[redacted]", "R08_MASKED_URL").toBe(true);
  expect(field(value, "studioUrl") === "https://studio.example/[redacted]/[redacted]", "R08_MASKED_STUDIO_URL").toBe(true);
  expect(field(value, "urlReach") === "network", "R08_REACH_RETAINED").toBe(true);
  const observe = field(value, "observe"), error = field(observe, "linkError");
  expect(field(observe, "projectName") === MASKED && field(observe, "projectId") === "project-7", "R08_OBSERVE_PROJECT").toBe(true);
  expect(field(observe, "captureContent") === false && field(observe, "link") === "failing", "R08_OBSERVE_FACTS").toBe(true);
  expect(field(error, "code") === MASKED && field(error, "message") === MASKED, "R08_MASKED_NESTED_ERROR").toBe(true);
  expect(field(field(observe, "alertsDeferred"), "reason") === MASKED, "R08_MASKED_DEFERRED_REASON").toBe(true);
}

describe("remote output R08", () => {
  for (const source of ["listing", "member", "detail", "health"] as const) {
    for (const unhealthy of [false, true]) {
      it.each(MODES)(`R08 status ${source} unhealthy=${unhealthy} $mode`, async ({ json }) => {
        const f = await fixture();
        const deletion = unhealthy ? {
          id: ECHO, kind: "delete", status: "failed", idempotencyKey: ECHO, error: ECHO, errorCode: ECHO
        } : null;
        const detail = { ...view(), deletion, ...(source === "detail" ? { accessToken: ACCESS_TOKEN } : {}) };
        const probe = { ...HEALTH, health: { ...HEALTH.health, httpStatus: unhealthy ? 503 : 200 },
          ...(source === "health" ? { accessToken: ACCESS_TOKEN } : {}) };
        const listing = { deployments: [{ ...IDENTITY, ...(source === "member" ? { accessToken: ACCESS_TOKEN } : {}) }],
          ...(source === "listing" ? { accessToken: ACCESS_TOKEN } : {}) };
        const fetchSpy = statusTransport(detail, probe, listing);
        const code = await deployCommand(f.args("status", json), f.io);
        concealed(f);
        expect(code === (unhealthy ? 1 : 0), "R08_STATUS_EXIT").toBe(true);
        marked(f.out);
        expect(fetchSpy.mock.calls.length === 3, "R08_REQUEST_COUNT").toBe(true);
        expect(fetchSpy.mock.calls.every(([, init]) => ownField(init ?? {}, "redirect") === "error" &&
          new Headers(ownField(init ?? {}, "headers")).get("authorization") === `Bearer ${CONTROL_TOKEN}`), "R08_REQUEST_BOUNDARY").toBe(true);
        if (json) {
          const value = parseOutput(f.out), deployment = field(value, "deployment");
          statusFacts(deployment);
          expect(field(value, "liveRevision") === 7 && field(field(value, "health"), "revision") === 7, "R08_HEALTH_REVISIONS").toBe(true);
          expect(field(field(value, "health"), "httpStatus") === (unhealthy ? 503 : 200), "R08_HEALTH_HTTP").toBe(true);
          expect(field(field(value, "health"), "status") === "ok" &&
            field(field(value, "health"), "checkedAt") === HEALTH.health.checkedAt, "R08_HEALTH_FACTS").toBe(true);
          if (unhealthy) {
            const operation = field(deployment, "deletion");
            expect(field(operation, "id") === MASKED && field(operation, "idempotencyKey") === MASKED, "R08_MASKED_DELETE_IDS").toBe(true);
            expect(field(operation, "kind") === "delete" && field(operation, "status") === "failed", "R08_DELETE_FACTS").toBe(true);
            expect(field(operation, "error") === MASKED && field(operation, "errorCode") === MASKED, "R08_MASKED_DELETE_ERROR").toBe(true);
          } else expect(field(deployment, "deletion") === null, "R08_NULL_DELETION").toBe(true);
          expect(f.err.length === 0, "R08_JSON_STDERR_EMPTY").toBe(true);
        } else {
          expect(f.out.join("\n").includes("  Note            " + MASKED), "R08_TEXT_NOTE").toBe(true);
          expect(f.out.join("\n").includes("  Observe         failing"), "R08_TEXT_OBSERVE").toBe(true);
          expect(unhealthy ? f.err.some((line) => line.includes("HTTP 503")) : f.err.length === 0, "R08_TEXT_FAILURE_ROUTE").toBe(true);
        }
      });
    }
  }

  for (const action of ["status", "teardown"] as const) {
    for (const ambiguous of [false, true]) {
      it.each(MODES)(`R08 lookup ${action} ambiguous=${ambiguous} $mode`, async ({ json }) => {
        const f = await fixture();
        const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => response({
          deployments: ambiguous ? [IDENTITY, { ...IDENTITY, id: "dep-other" }] : [], accessToken: ACCESS_TOKEN
        }));
        const code = await deployCommand(f.args(action, json), f.io);
        concealed(f);
        expect(code === 1 && f.out.length === 0 && f.err.length === 1, "R08_LOOKUP_FAILURE_ROUTE").toBe(true);
        expect(f.err.join("\n").includes(MASKED_NAME), "R08_LOOKUP_NAME_MASKED").toBe(true);
        expect(fetchSpy.mock.calls.length === 1, "R08_LOOKUP_NO_FURTHER_REQUEST").toBe(true);
      });
    }
  }

  it.each(MODES)("R08 shared catch sink $mode", async ({ json }) => {
    const f = await fixture();
    statusTransport({ ...view(), accessToken: ACCESS_TOKEN });
    const code = await deployCommand(f.args("status", json), {
      ...f.io, print: () => { throw new Error(ECHO); }
    });
    concealed(f);
    expect(code === 1 && f.out.length === 0, "R08_CATCH_EXIT").toBe(true);
    expect(f.err.join("\n") === MASKED, "R08_CATCH_SHARES_CREDENTIALS").toBe(true);
  });

  it.each(MODES)("R08 redact before endpoint terminal formatting $mode", async ({ json }) => {
    const f = await fixture();
    const access = `a-${randomUUID()}\u001b\u009b-tail`;
    const echo = `before ${access} after`;
    const detail = {
      ...view(), name: "sample", accessToken: access, url: "https://served.example", studioUrl: null, message: echo, urlNote: echo,
      observe: { projectName: echo, projectId: "project-7", captureContent: false, link: "failing",
        linkError: { code: "ordinary-code", message: echo }, alertsDeferred: null }
    };
    statusTransport(detail, HEALTH, { deployments: [{ id: IDENTITY.id, name: "sample" }] });
    const code = await deployCommand(f.args("status", json, "sample"), f.io);
    concealed(f, [access, access.split("\u001b\u009b").join("")]);
    expect(code === 0 && f.err.length === 0, "R08_TERMINAL_EXIT").toBe(true);
    expect(f.out.join("\n").includes("before [redacted] after"), "R08_TERMINAL_MASK_PRECEDES_FORMATTING").toBe(true);
    expect(!f.out.join("\n").includes("\u001b") && !f.out.join("\n").includes("\u009b"), "R08_TERMINAL_CONTROLS_ABSENT").toBe(true);
  });

  it.each(MODES)("R08 short bearer compatibility $mode", async ({ json }) => {
    const short = randomUUID().slice(0, 7);
    const f = await fixture(short);
    statusTransport({ ...view(), accessToken: ACCESS_TOKEN, message: short, urlNote: short });
    const code = await deployCommand(f.args("status", json), f.io);
    expect(!f.out.join("\n").includes(short) && !f.err.join("\n").includes(short), "R08_SHORT_BEARER_ABSENT").toBe(true);
    expect(code === 0 && f.err.length === 0, "R08_SHORT_BEARER_EXIT").toBe(true);
    marked(f.out);
  });
});

const RECEIPTS = [
  { id: "accepted", status: "deleting", volume: true },
  { id: "completed", status: "completed", volume: true },
  { id: "failed", status: "failed", volume: true },
  { id: "volume-retained", status: "completed", volume: false }
] as const;

describe("remote output R09", () => {
  for (const row of RECEIPTS) {
    it.each(MODES)(`R09 receipt ${row.id} $mode`, async ({ json }) => {
      const f = await fixture();
      let key: string | null = null;
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const method = ownField(init ?? {}, "method");
        if (String(input) === COLLECTION && method === "GET") return response({ deployments: [IDENTITY] });
        if (String(input) !== ENDPOINT || method !== "DELETE") throw new Error("UNEXPECTED_FIXTURE_REQUEST");
        key = new Headers(ownField(init ?? {}, "headers")).get("idempotency-key");
        return response({
          deployment: IDENTITY,
          operation: { id: ECHO, kind: "delete", status: row.status, idempotencyKey: key, accessToken: ACCESS_TOKEN },
          ...(row.status === "completed" ? { deleted: { ...IDENTITY, containers: 2, images: 3, volume: row.volume } } : {})
        }, 202);
      });
      const failed = row.status === "failed" || !row.volume;
      const code = await deployCommand(f.args("teardown", json), f.io);
      concealed(f);
      expect(code === (failed ? 1 : 0), "R09_TEARDOWN_EXIT").toBe(true);
      expect(fetchSpy.mock.calls.length === 2 && typeof key === "string", "R09_REQUEST_AND_KEY").toBe(true);
      marked(!json && failed ? f.err : f.out);
      if (json) {
        const value = parseOutput(f.out), operation = field(value, "operation");
        expect(field(field(value, "deployment"), "id") === IDENTITY.id &&
          field(field(value, "deployment"), "name") === MASKED_NAME, "R09_DEPLOYMENT_IDENTITY").toBe(true);
        expect(field(operation, "id") === MASKED, "R09_MASKED_OPERATION_ID").toBe(true);
        expect(field(operation, "status") === row.status && field(operation, "kind") === "delete", "R09_OPERATION_FACTS").toBe(true);
        expect(field(operation, "idempotencyKey") === key, "R09_OPERATION_CORRELATION").toBe(true);
        expect(field(operation, "accessToken") === undefined, "R09_CREDENTIAL_FIELD_NOT_FORWARDED").toBe(true);
        if (row.status === "completed") {
          const deleted = field(value, "deleted");
          expect(field(deleted, "id") === IDENTITY.id && field(deleted, "name") === MASKED_NAME, "R09_DELETED_IDENTITY").toBe(true);
          expect(field(deleted, "containers") === 2 && field(deleted, "images") === 3 && field(deleted, "volume") === row.volume, "R09_REMOVAL_FACTS").toBe(true);
        } else expect(field(value, "deleted") === undefined, "R09_NO_INVENTED_REMOVAL").toBe(true);
        expect(f.err.length === 0, "R09_JSON_STDERR_EMPTY").toBe(true);
      } else if (failed) {
        expect(f.out.length === 0 && f.err.join("\n").includes("Teardown failed"), "R09_FAILURE_STDERR").toBe(true);
        expect(!f.err.join("\n").includes("Removed"), "R09_NO_FALSE_COMPLETION").toBe(true);
      } else {
        expect(f.err.length === 0, "R09_TEXT_STDERR_EMPTY").toBe(true);
        expect(f.out.join("\n").includes(row.status === "completed" ? "Removed" : "Teardown accepted"), "R09_SUCCESS_WORDING").toBe(true);
      }
    });
  }

  for (const matched of [false, true]) {
    it.each(MODES)(`R09 recovery matched=${matched} $mode`, async ({ json }) => {
      const f = await fixture();
      const denied = response({ accessToken: ACCESS_TOKEN, error: ECHO }, 503);
      const reader = vi.spyOn(denied.body!, "getReader"), text = vi.spyOn(denied, "text"), readJson = vi.spyOn(denied, "json");
      const arrayBuffer = vi.spyOn(denied, "arrayBuffer");
      // A refused body's cancellation may never settle; recovery must not wait for it.
      const cancel = vi.spyOn(denied.body!, "cancel").mockReturnValue(new Promise<void>(() => {}));
      const reason = "r".repeat(500) + ACCESS_TOKEN + ` ${CONTROL_TOKEN}\u001b\u009b`;
      const errorCode = "c".repeat(116) + CONTROL_TOKEN + ` ${ACCESS_TOKEN}\u001b\u009b`;
      const expectedReason = ("r".repeat(500) + "[redacted] [redacted]").slice(0, 512);
      const expectedCode = ("c".repeat(116) + "[redacted] [redacted]").slice(0, 128);
      let key: string | null = null;
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const method = ownField(init ?? {}, "method");
        if (String(input) === COLLECTION && method === "GET") return response({ deployments: [IDENTITY] });
        if (String(input) !== ENDPOINT) throw new Error("UNEXPECTED_FIXTURE_ROUTE");
        if (method === "DELETE") {
          key = new Headers(ownField(init ?? {}, "headers")).get("idempotency-key");
          return denied;
        }
        if (method !== "GET") throw new Error("UNEXPECTED_FIXTURE_METHOD");
        return response({ ...view(), deletion: {
          id: ECHO, kind: "delete", status: "failed", idempotencyKey: matched ? key : "other-delete-intent",
          error: reason, errorCode, accessToken: ACCESS_TOKEN
        } });
      });
      const code = await deployCommand(f.args("teardown", json), f.io);
      concealed(f);
      expect(code === 1, "R09_RECOVERY_EXIT").toBe(true);
      const calls = fetchSpy.mock.calls;
      expect(calls.length === 3 && String(calls[0]?.[0]) === COLLECTION && String(calls[1]?.[0]) === ENDPOINT &&
        String(calls[2]?.[0]) === ENDPOINT, "R09_SELECTED_ID_ONLY").toBe(true);
      expect(ownField(calls[0]?.[1] ?? {}, "method") === "GET" && ownField(calls[1]?.[1] ?? {}, "method") === "DELETE" &&
        ownField(calls[2]?.[1] ?? {}, "method") === "GET", "R09_ONE_DELETE_ONE_RECOVERY").toBe(true);
      expect(calls.every(([, init]) => ownField(init ?? {}, "redirect") === "error" &&
        ownField(init ?? {}, "signal") === ownField(calls[0]?.[1] ?? {}, "signal") &&
        new Headers(ownField(init ?? {}, "headers")).get("authorization") === `Bearer ${CONTROL_TOKEN}`), "R09_ORIGINAL_REQUEST_BOUNDARY").toBe(true);
      expect(!new Headers(ownField(calls[2]?.[1] ?? {}, "headers")).has("idempotency-key"), "R09_RECOVERY_NO_DELETE_KEY").toBe(true);
      expect(reader.mock.calls.length === 0 && text.mock.calls.length === 0 && readJson.mock.calls.length === 0 &&
        arrayBuffer.mock.calls.length === 0 && cancel.mock.calls.length === 1, "R09_ERROR_BODY_UNREAD_CANCELLED").toBe(true);
      expect(![...f.out, ...f.err].join("\n").includes("\u001b") && ![...f.out, ...f.err].join("\n").includes("\u009b"), "R09_TERMINAL_CONTROLS_ABSENT").toBe(true);
      if (!matched) {
        expect(f.out.length === 0 && f.err.join("\n").includes("(503)"), "R09_UNCORRELATED_REFUSAL").toBe(true);
        expect(!f.err.join("\n").includes(expectedReason) && !f.err.join("\n").includes(expectedCode), "R09_UNCORRELATED_REASON_ABSENT").toBe(true);
      } else if (json) {
        const value = parseOutput(f.out), operation = field(value, "operation");
        expect(field(operation, "error") === expectedReason && field(operation, "errorCode") === expectedCode, "R09_MASK_BEFORE_TRUNCATION").toBe(true);
        expect(field(operation, "id") === MASKED && field(operation, "idempotencyKey") === key, "R09_RECOVERY_OPERATION_IDENTITY").toBe(true);
        expect(field(operation, "status") === "failed" && field(operation, "kind") === "delete", "R09_RECOVERY_OPERATION_FACTS").toBe(true);
        expect(field(field(value, "deployment"), "name") === MASKED_NAME && field(field(value, "deployment"), "id") === IDENTITY.id, "R09_RECOVERY_DEPLOYMENT").toBe(true);
        expect(field(value, "deleted") === undefined && f.err.length === 0, "R09_RECOVERY_JSON_ROUTE").toBe(true);
      } else {
        expect(f.out.length === 0 && f.err.join("\n").includes(expectedReason) && f.err.join("\n").includes(expectedCode), "R09_RECOVERY_STDERR_REASONS").toBe(true);
        // NAME contains credentials: replaying its redacted spelling would select the wrong deployment.
        expect(f.err.join("\n").includes("omega deploy status"), "R09_NO_ALTERED_RECOVERY_COMMAND").toBe(false);
        marked(f.err);
      }
    });
  }
});

// Every length pair is independent; the short ASCII needles cannot collide with ordinary prose,
// generated request keys or [redacted]. They are constructed at runtime, never used in test titles.
describe("remote shared catch R13", () => {
  for (const action of ["status", "teardown"] as const) {
    for (const bearerLength of [1, 7, 16]) {
      for (const accessLength of [1, 7, 16]) {
        it.each(MODES)(`R13 ${action} bearer=${bearerLength} access=${accessLength} $mode`, async ({ json }) => {
          const bearer = String.fromCharCode(94).repeat(bearerLength);
          const accessToken = String.fromCharCode(126).repeat(accessLength);
          const echo = `before ${bearer} / ${accessToken} after`;
          const f = await fixture(bearer);
          const identity = { id: "dep-output", name: "sample" };
          let terminalResponseReturned = false;
          let printedAfterResponse = false;
          let printAttempts = 0;
          let key: string | null = null;
          const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
            const method = ownField(init ?? {}, "method");
            if (String(input) === COLLECTION && method === "GET") return response({ deployments: [identity] });
            if (action === "status" && String(input) === ENDPOINT && method === "GET") {
              return response({
                ...identity, revision: 7, status: "live", liveRevision: 7,
                url: "https://served.example", studioUrl: null, message: null,
                urlReach: "network", urlNote: null, deletion: null
              });
            }
            if (action === "status" && String(input) === `${ENDPOINT}/health` && method === "GET") {
              terminalResponseReturned = true;
              return response({ ...HEALTH, accessToken });
            }
            if (action === "teardown" && String(input) === ENDPOINT && method === "DELETE") {
              key = new Headers(ownField(init ?? {}, "headers")).get("idempotency-key");
              terminalResponseReturned = true;
              return response({
                deployment: identity,
                operation: { id: "delete-output", kind: "delete", status: "completed", idempotencyKey: key, accessToken },
                deleted: { ...identity, containers: 1, images: 2, volume: true }
              }, 202);
            }
            throw new Error("R13_UNEXPECTED_FIXTURE_REQUEST");
          });
          const code = await deployCommand(f.args(action, json, identity.name), {
            ...f.io,
            print: () => {
              printAttempts += 1;
              printedAfterResponse = terminalResponseReturned;
              throw new Error(echo);
            }
          });
          concealed(f, [bearer, accessToken]);
          expect(printAttempts === 1 && printedAfterResponse, "R13_PRINT_THROWS_AFTER_RESPONSE").toBe(true);
          expect(code === 1 && f.out.length === 0, "R13_PRINT_FAILURE_EXIT").toBe(true);
          expect(f.err.length === 1 && f.err[0] === MASKED, "R13_OUTER_CATCH_SHARES_BOTH_CREDENTIALS").toBe(true);
          marked(f.err);
          expect(fetchSpy.mock.calls.length === (action === "status" ? 3 : 2), "R13_REQUEST_COUNT").toBe(true);
          expect(fetchSpy.mock.calls.every(([, init]) => ownField(init ?? {}, "redirect") === "error" &&
            new Headers(ownField(init ?? {}, "headers")).get("authorization") === `Bearer ${bearer}`), "R13_BEARER_UNCHANGED_ON_WIRE").toBe(true);
          if (action === "teardown") expect(typeof key === "string", "R13_TEARDOWN_KEY_RECEIVED").toBe(true);
        });
      }
    }
  }
});
