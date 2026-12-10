import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseDeploymentView } from "@omega/agent-server";
import { deployCommand } from "./deploy-command.js";
import { deploymentEndpointLines, deploymentUrlText } from "./deploy-endpoint-output.js";

// Contract fixtures, not EE acceptance evidence. No network, Docker, real credentials or project required.
const TOKEN = "fixed-fake-cli-pick2-bearer";
const PRIVATE = "fixed-fake-private-diagnostic";
const BASE = "https://control.example/omega";
const COLLECTION = `${BASE}/workspace/deployments`;
const ENDPOINT = `${COLLECTION}/dep-123`;
const VIEW = {
  id: "dep-123", name: "sample", revision: 2, status: "live", liveRevision: 2,
  url: "https://served.example", studioUrl: null, message: null, urlReach: "network", urlNote: null
};
const HEALTH = { health: { status: "ok", httpStatus: 200, revision: 2, checkedAt: "2026-11-01T10:00:00Z" }, liveRevision: 2 };
const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
function capture() {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (s: string) => { out.push(s); }, printError: (s: string) => { err.push(s); }, env: {} } };
}
async function flags(action: "status" | "teardown", asJson = false) {
  const root = await mkdtemp(path.join(tmpdir(), "omega-cli-pick2-"));
  roots.push(root);
  const tokenFile = path.join(root, "fake-token");
  await writeFile(tokenFile, TOKEN, { mode: 0o600 });
  return [action, "--control-plane", BASE, "--token-file", tokenFile, "--project", root, "--name", VIEW.name,
    ...(action === "teardown" ? ["--yes"] : []), ...(asJson ? ["--json"] : [])];
}
function errorResponse(status: number) {
  const response = json({ error: { message: PRIVATE, accessToken: TOKEN } }, status);
  const text = vi.spyOn(response, "text");
  const readJson = vi.spyOn(response, "json");
  const arrayBuffer = vi.spyOn(response, "arrayBuffer");
  const cancel = vi.spyOn(response.body!, "cancel");
  const reader = vi.spyOn(response.body!, "getReader");
  return { response, text, readJson, arrayBuffer, cancel, reader };
}
function unread(error: ReturnType<typeof errorResponse>) {
  expect(error.text).not.toHaveBeenCalled();
  expect(error.readJson).not.toHaveBeenCalled();
  expect(error.arrayBuffer).not.toHaveBeenCalled();
  expect(error.reader).not.toHaveBeenCalled();
  expect(error.cancel).toHaveBeenCalledTimes(1);
}
function privateFieldsAbsent(run: ReturnType<typeof capture>) {
  const output = [...run.out, ...run.err].join("\n");
  expect(output).not.toContain(TOKEN);
  expect(output).not.toContain(PRIVATE);
  expect(output).not.toMatch(/\u001b|\u009b/);
}
function receipt(init: RequestInit | undefined, deleted: Record<string, unknown>) {
  return {
    deployment: { id: VIEW.id, name: VIEW.name },
    operation: { id: "del-0123456789abcdef", kind: "delete", status: "completed", idempotencyKey: new Headers(init?.headers).get("idempotency-key") },
    deleted: { id: VIEW.id, name: VIEW.name, containers: 2, images: 3, volume: true, ...deleted }
  };
}
function statusTransport(view: Record<string, unknown> = VIEW, health: unknown = HEALTH) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    if (init?.method !== "GET") throw new Error("Unexpected fixture method");
    if (String(input) === COLLECTION) return json({ deployments: [view] });
    if (String(input) === ENDPOINT) return json(view);
    if (String(input) === `${ENDPOINT}/health`) return json(health);
    throw new Error("Unexpected fixture URL");
  });
}

describe("remote teardown removal facts", () => {
  it.each([false, true])("retains containers/images/volume in JSON when volume=%s", async (volume) => {
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => init?.method === "GET"
      ? json({ deployments: [VIEW] })
      : json({ ...receipt(init, { volume, accessToken: PRIVATE }), internal: PRIVATE }, 202));
    const run = capture();
    const code = await deployCommand(await flags("teardown", true), run.io);
    expect(run.out).toHaveLength(1);
    expect(JSON.parse(run.out[0]!)).toMatchObject({
      deployment: { id: VIEW.id, name: VIEW.name }, operation: { kind: "delete", status: "completed" },
      deleted: { id: VIEW.id, name: VIEW.name, containers: 2, images: 3, volume }
    });
    expect(code).toBe(volume ? 0 : 1);
    expect(fetch).toHaveBeenCalledTimes(2);
    privateFieldsAbsent(run);
  });

  it.each([false, true])("human completion is conditional on volume=%s", async (volume) => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => init?.method === "GET"
      ? json({ deployments: [VIEW] }) : json(receipt(init, { volume }), 202));
    const run = capture();
    const code = await deployCommand(await flags("teardown"), run.io);
    if (volume) {
      expect(code).toBe(0);
      expect(run.out).toContain("Removed sample.");
      expect(run.err).toEqual([]);
    } else {
      expect([...run.out, ...run.err].join("\n")).not.toContain("Removed sample");
      expect(code).toBe(1);
    }
  });

  it.each([
    { volume: "false" }, { volume: null }, { containers: -1 }, { containers: 1.5 },
    { images: "3" }, { images: Number.MAX_SAFE_INTEGER + 1 }
  ])("does not certify malformed removal facts %j", async (deleted) => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => init?.method === "GET"
      ? json({ deployments: [VIEW] }) : json(receipt(init, deleted), 202));
    const run = capture();
    expect(await deployCommand(await flags("teardown"), run.io)).toBe(1);
    expect(run.err.length).toBeGreaterThan(0);
    expect(run.out.join("\n")).not.toContain("Removed");
  });
});

describe("DELETE 503 reads only the subsequent allowlisted detail view", () => {
  it.each([false, true])("reports the matching failed delete without reading its error body (JSON=%s)", async (asJson) => {
    const denied = errorResponse(503);
    const safeReason = `fixture-delete-reason ${TOKEN}\u001b\u009b`;
    let key: string | null = null;
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (String(input) === COLLECTION) return json({ deployments: [VIEW] });
      if (String(input) !== ENDPOINT) throw new Error("Unexpected fixture URL");
      if (init?.method === "DELETE") {
        key = new Headers(init.headers).get("idempotency-key");
        return denied.response;
      }
      return json({ ...VIEW, accessToken: PRIVATE, deletion: {
        id: "del-0123456789abcdef", kind: "delete", status: "failed", idempotencyKey: key,
        error: safeReason, errorCode: "delete_failed", accessToken: PRIVATE, diagnostic: PRIVATE,
        actor: { token: PRIVATE }, result: { diagnostic: PRIVATE }
      } });
    });
    const run = capture();
    expect(await deployCommand(await flags("teardown", asJson), run.io)).toBe(1);
    expect(fetch.mock.calls.map(([url, init]) => [String(url), init?.method])).toEqual([
      [COLLECTION, "GET"], [ENDPOINT, "DELETE"], [ENDPOINT, "GET"]
    ]);
    unread(denied);
    for (const [, init] of fetch.mock.calls) {
      expect(init?.redirect).toBe("error");
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${TOKEN}`);
      expect(init?.signal).toBe(fetch.mock.calls[0]![1]?.signal);
    }
    expect(new Headers(fetch.mock.calls[2]![1]?.headers).has("idempotency-key")).toBe(false);
    if (asJson) {
      expect(run.out).toHaveLength(1);
      expect(JSON.parse(run.out[0]!)).toMatchObject({
        deployment: { id: VIEW.id, name: VIEW.name },
        operation: { kind: "delete", status: "failed", idempotencyKey: key, errorCode: "delete_failed", error: "fixture-delete-reason [redacted]" }
      });
      expect(run.err).toEqual([]);
    } else {
      expect(run.out).toEqual([]);
      expect(run.err.join("\n")).toContain("fixture-delete-reason [redacted]");
      expect(run.err.join("\n")).toContain("delete_failed");
      expect(run.err.join("\n")).toContain("omega deploy status --control-plane");
    }
    privateFieldsAbsent(run);
  });

  it.each(["missing", "wrong-key", "wrong-identity", "wrong-kind", "not-failed", "refused", "network"])(
    "does not attribute an unverified follow-up (%s) to this failed DELETE", async (shape) => {
      const denied = errorResponse(503), followup = errorResponse(403);
      let key: string | null = null;
      const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        if (String(input) === COLLECTION) return json({ deployments: [VIEW] });
        if (init?.method === "DELETE") { key = new Headers(init.headers).get("idempotency-key"); return denied.response; }
        if (shape === "refused") return followup.response;
        if (shape === "network") throw new Error(PRIVATE);
        const deletion = shape === "missing" ? null : {
          id: "del-0123456789abcdef", kind: shape === "wrong-kind" ? "rotate" : "delete",
          status: shape === "not-failed" ? "deleting" : "failed",
          idempotencyKey: shape === "wrong-key" ? "omega-teardown-other-intent" : key,
          error: "unrelated-operation-reason", errorCode: "delete_failed"
        };
        return json({ ...VIEW, id: shape === "wrong-identity" ? "dep-other" : VIEW.id, deletion });
      });
      const run = capture();
      expect(await deployCommand(await flags("teardown"), run.io)).toBe(1);
      expect(fetch.mock.calls.map(([url, init]) => [String(url), init?.method])).toEqual([
        [COLLECTION, "GET"], [ENDPOINT, "DELETE"], [ENDPOINT, "GET"]
      ]);
      unread(denied);
      if (shape === "refused") unread(followup);
      expect(run.err.length).toBeGreaterThan(0);
      expect([...run.out, ...run.err].join("\n")).not.toMatch(/Removed sample|unrelated-operation-reason/);
      privateFieldsAbsent(run);
    }
  );

  it.each([401, 403, 404, 409])("does not follow up or retry a non-503 DELETE refusal (%s)", async (status) => {
    const denied = errorResponse(status);
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) =>
      init?.method === "DELETE" ? denied.response : json({ deployments: [VIEW] }));
    const run = capture();
    expect(await deployCommand(await flags("teardown"), run.io)).toBe(1);
    expect(fetch).toHaveBeenCalledTimes(2);
    unread(denied);
    privateFieldsAbsent(run);
  });
});

describe("remote status truthfulness", () => {
  it.each([false, true])("distinguishes deleting from absent even with a still-healthy revision (JSON=%s)", async (asJson) => {
    const deletion = { id: "del-0123456789abcdef", kind: "delete", status: "deleting", idempotencyKey: "fixed-fake-intent" };
    statusTransport({ ...VIEW, deletion });
    const deleting = capture();
    expect(await deployCommand(await flags("status", asJson), deleting.io)).toBe(1);
    if (asJson) expect(JSON.parse(deleting.out.join("\n"))).toMatchObject({ deployment: { id: VIEW.id, deletion } });
    else expect([...deleting.out, ...deleting.err].join("\n")).toMatch(/delet(?:ing|ion.*progress)/i);
    expect([...deleting.out, ...deleting.err].join("\n")).not.toMatch(/No deployment named|Removed sample/);
    vi.restoreAllMocks();
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(json({ deployments: [] }));
    const absent = capture();
    expect(await deployCommand(await flags("status", asJson), absent.io)).toBe(1);
    expect(absent.out).toEqual([]);
    expect(absent.err.join("\n")).toContain("No deployment named sample.");
    expect(absent.err.join("\n")).not.toMatch(/deleting|Removed sample/);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    { label: "HTTP health", view: VIEW, health: { ...HEALTH, health: { ...HEALTH.health, httpStatus: 503 } }, reason: /(?:health|HTTP).*503/i },
    { label: "unhealthy", view: VIEW, health: { ...HEALTH, health: { ...HEALTH.health, status: "unavailable", httpStatus: null } }, reason: /health.*unavailable/i },
    { label: "probe revision", view: VIEW, health: { ...HEALTH, health: { ...HEALTH.health, revision: 1 } }, reason: /revision.*(?:match|differ|chang)/i },
    { label: "detail live revision", view: { ...VIEW, liveRevision: 1 }, health: HEALTH, reason: /revision.*(?:match|differ|chang)/i },
    { label: "health live revision", view: VIEW, health: { ...HEALTH, liveRevision: 1 }, reason: /revision.*(?:match|differ|chang)/i },
    { label: "not live", view: { ...VIEW, status: "building" }, health: HEALTH, reason: /(?:not live|building)/i }
  ])("CLI25 names the failed condition on stderr: $label", async ({ view, health, reason }) => {
    statusTransport(view, health);
    const run = capture();
    expect(await deployCommand(await flags("status"), run.io)).toBe(1);
    expect(run.err.some((line) => reason.test(line))).toBe(true);
  });

  it("has no failure explanation for a matching healthy live revision", async () => {
    const fetch = statusTransport();
    const run = capture();
    expect(await deployCommand(await flags("status", true), run.io)).toBe(0);
    expect(run.err).toEqual([]);
    expect(JSON.parse(run.out.join("\n"))).toMatchObject({ deployment: VIEW, ...HEALTH });
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it.each(["deployment-host", "network", null])("CLI22 reuses endpoint output with reach %s even without a note", async (urlReach) => {
    const view = { ...VIEW, urlReach, urlNote: null, observe: { projectName: "deploy/sample", projectId: "project-1", captureContent: false, link: "linked", linkError: null, alertsDeferred: null } };
    const fetch = statusTransport(view);
    const run = capture();
    expect(await deployCommand(await flags("status"), run.io)).toBe(0);
    const parsed = parseDeploymentView(view);
    expect(run.out).toContain(`  URL             ${deploymentUrlText(parsed)}`);
    for (const line of deploymentEndpointLines(parsed)) expect(run.out).toContain(line);
    expect(deploymentEndpointLines(parsed).length).toBeGreaterThan(0);
    expect(fetch.mock.calls.every(([url]) => String(url).startsWith(COLLECTION))).toBe(true);
  });

  it("CLI22 reuses the no-endpoint fallback and labelled note without inventing reach", async () => {
    const view = { ...VIEW, url: null, urlReach: "network", urlNote: "fixture-endpoint-note" };
    statusTransport(view);
    const run = capture();
    expect(await deployCommand(await flags("status"), run.io)).toBe(0);
    const parsed = parseDeploymentView(view);
    expect(run.out).toContain(`  URL             ${deploymentUrlText(parsed)}`);
    for (const line of deploymentEndpointLines(parsed)) expect(run.out).toContain(line);
    expect(run.out.join("\n")).not.toContain("reported as reachable");
  });

  it.each(["status", "teardown"] as const)("CLI20 names the action for a refused %s request", async (action) => {
    const denied = errorResponse(403);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => String(input) === COLLECTION
      ? json({ deployments: [VIEW] }) : denied.response);
    const run = capture();
    expect(await deployCommand(await flags(action), run.io)).toBe(1);
    const error = run.err.join("\n");
    expect(error).toMatch(action === "status" ? /status/i : /teardown|delet/i);
    expect(error).toContain("(403)");
    expect(error).toContain("--token-file");
    expect(error).not.toMatch(/refused (?:GET|DELETE|the deploy\b)/);
    unread(denied);
    privateFieldsAbsent(run);
  });
});
