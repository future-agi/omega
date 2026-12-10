import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as agentServer from "@omega/agent-server";
import { deployCommand } from "./deploy-command.js";
import { createDeployOutputRedactor } from "./deploy-connection-output.js";
import { controlPlaneTokenStore } from "./deploy-control-plane-token.js";
import { ownField } from "./own-fields.js";

// Deterministic synthetic credentials, fake transport/client fixtures only. No real network or Docker.
// Test ids/titles and every failure message are fixed; assertions never dump credential-bearing values.
const CONTROL_TOKEN = "fixture-bearer-a";
const ACCESS_TOKEN = "fixture-access-b";
const ECHO = `before ${CONTROL_TOKEN} / ${ACCESS_TOKEN} after`;
const MASKED = "before [redacted] / [redacted] after";
const BASE = "https://deploy.example/omega";
const COLLECTION = `${BASE}/workspace/deployments`;
const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));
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
function concealed(lines: readonly string[], credentials: readonly string[] = [CONTROL_TOKEN, ACCESS_TOKEN]): void {
  const output = lines.join("\n");
  for (const credential of credentials) {
    expect(!output.includes(credential), "Credential boundary: invocation credential is absent").toBe(true);
  }
}
function marked(lines: readonly string[], credentials: readonly string[] = [CONTROL_TOKEN, ACCESS_TOKEN]): void {
  concealed(lines, credentials);
  expect(lines.join("\n").includes("[redacted]"), "Credential boundary: replacement is visible").toBe(true);
}
function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}
function parseOutput(lines: readonly string[]): unknown {
  try { return JSON.parse(lines.join("\n")); }
  catch { throw new Error("Fixture output is not one JSON result."); }
}
function view(status: "live" | "building" | "failed" = "live", bearer = CONTROL_TOKEN, accessToken = ACCESS_TOKEN) {
  const echo = `before ${bearer} / ${accessToken} after`;
  return {
    id: "dep-output", name: echo, revision: 7, status,
    url: `https://served.example/${bearer}/${accessToken}`,
    studioUrl: `https://studio.example/${bearer}/${accessToken}`,
    message: echo, urlReach: "network" as const, urlNote: echo,
    observe: {
      projectName: "ordinary-project", projectId: "project-7", captureContent: false,
      link: "failing" as const, linkError: { code: echo, message: echo }, alertsDeferred: { reason: "ordinary-reason" }
    }
  };
}
async function fixture(bearer = CONTROL_TOKEN, accessToken = ACCESS_TOKEN) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-deploy-redaction-")));
  roots.push(root);
  const project = path.join(root, "project");
  await cp(FIXTURE, project, { recursive: true });
  const credential = path.join(root, "control.token");
  await writeFile(credential, bearer, { mode: 0o600 });
  const captured = capture();
  const args = ["--project", project, "--control-plane", BASE, "--token-file", credential];
  const tokenFile = controlPlaneTokenStore(project, BASE, "serve-fixture").file("dep-output");
  return {
    ...captured, project, credential, tokenFile,
    view: (status: "live" | "building" | "failed" = "live") => ({ ...view(status, bearer, accessToken), accessToken }),
    run: (json: boolean) => deployCommand([...args, ...(json ? ["--json"] : [])], captured.io)
  };
}

// Own-field reads also keep assertions independent of any polluted Object.prototype.
function field(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" ? ownField(value, key) : undefined;
}
function preserved(value: unknown): void {
  expect(field(value, "id") === "dep-output", "Output facts: id is retained").toBe(true);
  expect(field(value, "revision") === 7, "Output facts: revision is retained").toBe(true);
  expect(field(value, "status") === "live", "Output facts: status is retained").toBe(true);
  expect(field(value, "name") === MASKED, "Output values: name is masked in place").toBe(true);
  expect(field(value, "message") === MASKED, "Output values: message is masked in place").toBe(true);
  expect(field(value, "url") === "https://served.example/[redacted]/[redacted]", "Output values: URL is masked in place").toBe(true);
  const observe = field(value, "observe");
  expect(field(observe, "projectName") === "ordinary-project", "Output facts: project is retained").toBe(true);
  expect(field(observe, "captureContent") === false, "Output facts: false is retained").toBe(true);
  const error = field(observe, "linkError");
  expect(field(error, "code") === MASKED && field(error, "message") === MASKED, "Output values: nested error fields are masked").toBe(true);
}

describe("deploy invocation credential-aware output", () => {
  it("R01 masks literal longest matches, nested arrays and objects without changing keys or inputs", () => {
    const output = createDeployOutputRedactor();
    const short = "fixture-overlap";
    const long = `${short}-longer`;
    const literal = "fixture.[x]$&";
    output.remember(short);
    output.remember(long);
    output.remember(literal);
    output.remember("short"); // Every nonempty accepted credential is a needle, however short.
    const input = {
      [long]: "ordinary-key-value",
      error: { message: `${long} ${short} ${literal} ${long}`, code: "ordinary-code" },
      array: [long, { nested: literal }, [short, null, false, 7]],
      keep: "ordinary", short: "short"
    };
    const result = output.value(input);
    expect(Object.hasOwn(result, long), "R01 keys are unchanged").toBe(true);
    expect(result.error.message === "[redacted] [redacted] [redacted] [redacted]", "R01 literal and overlapping values are fully masked").toBe(true);
    expect(JSON.stringify(result.array) === '["[redacted]",{"nested":"[redacted]"},["[redacted]",null,false,7]]', "R01 nested arrays retain shape and scalar values").toBe(true);
    expect(result.keep === "ordinary" && result.short === "[redacted]" && result.error.code === "ordinary-code", "R01 unrelated values are unchanged and a short credential is masked").toBe(true);
    expect(input.error.message.includes(long), "R01 original data is not mutated").toBe(true);
    expect(createDeployOutputRedactor().text(long) === long, "R01 credentials do not carry across invocations").toBe(true);
  });

  it("R02 copies only own fields and uses captured literal primitives", () => {
    const output = createDeployOutputRedactor();
    output.remember(CONTROL_TOKEN);
    output.remember(ACCESS_TOKEN);
    const source = Object.assign(Object.create({ inherited: ECHO, toJSON: () => ECHO }) as Record<string, unknown>, { message: ECHO });
    const array = new Array<unknown>(2);
    array[1] = source;
    const result = output.value(array);
    expect(JSON.stringify(result) === `[null,{"message":${JSON.stringify(MASKED)}}]`, "R02 inherited fields and serialization hooks are ignored").toBe(true);
    let masked = "";
    const originalSplit = String.prototype.split, originalIndexOf = String.prototype.indexOf, originalSlice = String.prototype.slice;
    const split = vi.spyOn(String.prototype, "split").mockImplementation(function (this: string, separator, limit) {
      return this === ECHO ? [ECHO] : Reflect.apply(originalSplit, this, [separator, limit]);
    });
    const indexOf = vi.spyOn(String.prototype, "indexOf").mockImplementation(function (this: string, needle, from) {
      return this === ECHO ? -1 : Reflect.apply(originalIndexOf, this, [needle, from]);
    });
    const slice = vi.spyOn(String.prototype, "slice").mockImplementation(function (this: string, start, end) {
      return this === ECHO ? ECHO : Reflect.apply(originalSlice, this, [start, end]);
    });
    try { masked = output.text(ECHO); }
    finally { slice.mockRestore(); indexOf.mockRestore(); split.mockRestore(); }
    expect(masked === MASKED, "R02 captured matching and slicing cannot be replaced").toBe(true);
  });

  it.each(MODES)("R03 masks ordinary deploy output through the real protocol parser in $mode mode", async ({ json }) => {
    const f = await fixture();
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => response({ ...view(), accessToken: ACCESS_TOKEN }, 201));
    expect(await f.run(json) === 0, "R03 deploy succeeds").toBe(true);
    marked(f.out);
    concealed(f.err);
    expect(f.err.length === 0, "R03 success has no stderr").toBe(true);
    expect((await readFile(f.tokenFile, "utf8")).trim() === ACCESS_TOKEN, "R03 raw credential is persisted rather than the display marker").toBe(true);
    if (json) {
      expect(f.out.length === 1, "R03 JSON is a single result").toBe(true);
      const value = parseOutput(f.out);
      preserved(value);
      expect(field(value, "tokenFile") === f.tokenFile, "R03 token path is retained").toBe(true);
      expect(field(value, "displayStatus") === "live", "R03 display status is retained").toBe(true);
      expect(!Object.hasOwn(value as object, "accessToken"), "R03 create-only credential is not a public field").toBe(true);
    } else {
      expect(f.out.some((line) => line.includes(`Deployed ${MASKED} revision 7: live`)), "R03 human headline keeps ordinary facts").toBe(true);
      expect(f.out.some((line) => line.includes("Observe") && line.includes(MASKED)), "R03 endpoint diagnostic is masked").toBe(true);
    }
  });

  it.each(MODES)("R04 preserves newly retained deletion facts and nested arrays at the client boundary in $mode mode", async ({ json }) => {
    const f = await fixture();
    // The pinned wire parser has no array-valued view field and predates deletion metadata. Supply
    // an evolved client view at that API seam instead of changing the wire allowlist in this pick.
    const extended = { ...view(), deletion: {
      id: "delete-7", kind: "delete", status: "failed", idempotencyKey: "request-7",
      error: ECHO, errorCode: ECHO, diagnostics: [{ message: ECHO }, [CONTROL_TOKEN, ACCESS_TOKEN, "ordinary", null, false, 7]]
    } };
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("R04 unexpected transport request"));
    vi.spyOn(agentServer, "deployToControlPlane").mockImplementation(async (options) => {
      await ownField(options, "onAccessToken")?.(ACCESS_TOKEN, extended.id);
      ownField(options, "onStatus")?.(extended as never);
      return extended as never;
    });
    expect(await f.run(json) === 0, "R04 deploy succeeds").toBe(true);
    marked(f.out);
    concealed(f.err);
    if (json) {
      const value = parseOutput(f.out);
      preserved(value);
      const deletion = field(value, "deletion");
      expect(field(deletion, "id") === "delete-7" && field(deletion, "kind") === "delete", "R04 deletion identity and capability are retained").toBe(true);
      expect(field(deletion, "status") === "failed" && field(deletion, "idempotencyKey") === "request-7", "R04 deletion status and key are retained").toBe(true);
      expect(field(deletion, "error") === MASKED && field(deletion, "errorCode") === MASKED, "R04 deletion diagnostic strings are masked").toBe(true);
      expect(JSON.stringify(field(deletion, "diagnostics")) === JSON.stringify([{ message: MASKED }, ["[redacted]", "[redacted]", "ordinary", null, false, 7]]), "R04 array fields are retained and recursively masked").toBe(true);
    }
  });

  it.each(MODES)("R05 masks failure messages and error deployment URLs in $mode mode", async ({ json }) => {
    const f = await fixture();
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => response({ ...view("failed"), accessToken: ACCESS_TOKEN }, 201));
    expect(await f.run(json) === 1, "R05 failed deployment returns nonzero").toBe(true);
    concealed(f.out);
    marked(f.err);
    expect(f.err.some((line) => line === "Deployment: https://served.example/[redacted]/[redacted]"), "R05 catch deployment URL is masked").toBe(true);
    expect(f.err.some((line) => line.includes(MASKED)), "R05 catch message is masked").toBe(true);
    expect(f.err.some((line) => line.includes(f.tokenFile)), "R05 credential custody notice survives").toBe(true);
    expect((await readFile(f.tokenFile, "utf8")).trim() === ACCESS_TOKEN, "R05 failed deployment keeps raw credential on disk").toBe(true);
  });

  it.each(MODES)("R06 masks echoed HTTP error bodies and credential-bearing failure-note paths in $mode mode", async ({ json }) => {
    const f = await fixture();
    const id = `dep-${CONTROL_TOKEN}-${ACCESS_TOKEN}`;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => ownField(init ?? {}, "method") === "POST"
      ? response({ ...view("building"), id, accessToken: ACCESS_TOKEN }, 201)
      : response({ error: { message: ECHO, details: [CONTROL_TOKEN, { access: ACCESS_TOKEN }] } }, 503));
    expect(await f.run(json) === 1, "R06 refused poll returns nonzero").toBe(true);
    concealed(f.out);
    marked(f.err);
    // This is still valid when the composed client refuses to reflect error bodies at all.
    expect(f.err.some((line) => line.includes("503")), "R06 HTTP status is retained").toBe(true);
    expect(f.err.some((line) => line.includes("Deployment access token saved") && line.includes("[redacted]")), "R06 failure-note path is masked").toBe(true);
  });

  it("R07 registers a create-only token before a failed persistence attempt", async () => {
    const f = await fixture();
    const id = `dep-${CONTROL_TOKEN}-${ACCESS_TOKEN}`;
    const target = controlPlaneTokenStore(f.project, BASE, "serve-fixture").file(id);
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      await mkdir(target, { recursive: true });
      return response({ ...view(), id, accessToken: ACCESS_TOKEN }, 201);
    });
    expect(await f.run(true) === 1, "R07 persistence failure returns nonzero").toBe(true);
    concealed(f.out);
    marked(f.err);
    expect(f.err.some((line) => line.includes("could not be saved") && line.includes("EISDIR")), "R07 recovery and errno remain available").toBe(true);
    expect(f.err.some((line) => line.includes("token-rotation instructions")), "R07 truthful recovery advice is retained").toBe(true);
  });
});

describe("deploy credential boundary: every nonempty accepted credential is masked", () => {
  it.each([1, 7, 8])("R01b masks a %i-unit credential in text and nested values", (length) => {
    const output = createDeployOutputRedactor();
    const credential = "Q".repeat(length);
    output.remember(credential);
    output.remember("");
    const text = output.text(`before ${credential} after`);
    expect(text === "before [redacted] after", "R01b text sink masks the short credential").toBe(true);
    const value = output.value({ message: `x${credential}y`, nested: [{ url: `https://h.example/${credential}` }], count: 3 });
    expect(JSON.stringify(value) === JSON.stringify({ message: "x[redacted]y", nested: [{ url: "https://h.example/[redacted]" }], count: 3 }), "R01b value sink masks nested strings and keeps scalars").toBe(true);
    expect(output.text("unrelated") === "unrelated", "R01b an empty string is never a needle").toBe(true);
  });
});

// Runtime synthetic ASCII needles do not occur in fixture prose, paths, statuses or the marker.
// Cross both lengths independently so a long companion cannot hide a short-credential regression.
describe("ordinary deploy short-credential fixtures", () => {
  for (const bearerLength of [1, 7]) {
    for (const accessLength of [1, 7]) {
      it.each(MODES)(`R11 view bearer=${bearerLength} access=${accessLength} $mode`, async ({ json }) => {
        const bearer = String.fromCharCode(94).repeat(bearerLength);
        const accessToken = String.fromCharCode(126).repeat(accessLength);
        const credentials = [bearer, accessToken];
        const f = await fixture(bearer, accessToken);
        const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
          if (String(input) !== COLLECTION || ownField(init ?? {}, "method") !== "POST") throw new Error("R11 unexpected fixture request");
          return response(f.view(), 201);
        });
        const code = await f.run(json);
        marked(f.out, credentials);
        concealed(f.err, credentials);
        expect(code === 0 && f.err.length === 0, "R11 short credentials preserve the success exit").toBe(true);
        expect(fetchSpy.mock.calls.length === 1 && fetchSpy.mock.calls.every(([, init]) =>
          new Headers(ownField(init ?? {}, "headers")).get("authorization") === `Bearer ${bearer}`), "R11 selected bearer reaches the fake control plane").toBe(true);
        expect((await readFile(f.tokenFile, "utf8")).trim() === accessToken, "R11 create-only credential is persisted unchanged").toBe(true);
        if (json) {
          expect(f.out.length === 1, "R11 JSON is a single result").toBe(true);
          const value = parseOutput(f.out);
          preserved(value);
          expect(field(value, "tokenFile") === f.tokenFile && field(value, "displayStatus") === "live", "R11 custody path and display status survive masking").toBe(true);
          expect(!Object.hasOwn(value as object, "accessToken"), "R11 create-only credential is not a public field").toBe(true);
        } else {
          expect(f.out.some((line) => line === `  revision 7: live (${MASKED})`), "R11 status message is masked without losing its status").toBe(true);
          expect(f.out.some((line) => line.includes("https://served.example/[redacted]/[redacted]")), "R11 endpoint URL is masked in place").toBe(true);
          expect(f.out.some((line) => line.includes("Observe") && line.includes(MASKED)), "R11 nested diagnostic is masked in text").toBe(true);
          expect(f.out.some((line) => line === `Deployed ${MASKED} revision 7: live`), "R11 headline facts survive masking").toBe(true);
        }
      });

      for (const failure of ["deployment", "http"] as const) {
        it.each(MODES)(`R12 ${failure} bearer=${bearerLength} access=${accessLength} $mode`, async ({ json }) => {
          const bearer = String.fromCharCode(94).repeat(bearerLength);
          const accessToken = String.fromCharCode(126).repeat(accessLength);
          const credentials = [bearer, accessToken];
          const f = await fixture(bearer, accessToken);
          const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
            const method = ownField(init ?? {}, "method");
            if (String(input) === COLLECTION && method === "POST") {
              return response(f.view(failure === "deployment" ? "failed" : "building"), 201);
            }
            if (failure === "http" && String(input) === `${COLLECTION}/dep-output` && method === "GET") {
              return response({ error: { message: f.view().message, details: [bearer, { access: accessToken }] } }, 503);
            }
            throw new Error("R12 unexpected fixture request");
          });
          const code = await f.run(json);
          concealed(f.out, credentials);
          concealed(f.err, credentials);
          expect(code === 1, "R12 short credentials preserve the failure exit").toBe(true);
          expect(fetchSpy.mock.calls.length === (failure === "deployment" ? 1 : 2), "R12 expected failure path is reached").toBe(true);
          expect(fetchSpy.mock.calls.every(([, init]) => new Headers(ownField(init ?? {}, "headers")).get("authorization") === `Bearer ${bearer}`), "R12 selected bearer is unchanged on the wire").toBe(true);
          expect(f.err.some((line) => line === `Deployment access token saved to ${f.tokenFile}.`), "R12 custody notice survives masking").toBe(true);
          expect((await readFile(f.tokenFile, "utf8")).trim() === accessToken, "R12 failure retains the raw create-only credential on disk").toBe(true);
          if (json) expect(f.out.length === 0, "R12 failures do not emit a JSON success result").toBe(true);
          if (failure === "deployment") {
            marked(f.err, credentials);
            expect(f.err.length === 3, "R12 deployment failure reaches all outer catch diagnostics").toBe(true);
            expect(f.err.some((line) => line === `Deployment dep-output revision 7 failed: ${MASKED}`), "R12 outer catch masks the failed deployment message").toBe(true);
            expect(f.err.some((line) => line === "Deployment: https://served.example/[redacted]/[redacted]"), "R12 outer catch masks the failed deployment URL").toBe(true);
          } else {
            // The owner base reflects error.message; a composed client may discard refusal bodies.
            // Either way the outer catch must report the HTTP failure without either raw credential.
            expect(f.err.length === 2 && f.err.some((line) => line.includes("503")), "R12 outer catch retains the HTTP failure status").toBe(true);
          }
        });
      }
    }
  }
});
