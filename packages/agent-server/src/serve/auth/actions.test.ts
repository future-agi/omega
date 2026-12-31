// The auth action table's contract: every protocol operation is classified (a new operation without a row fails
// here), the table names no operation that does not exist, the operator-only Studio operations are refused in serve
// to every principal but the operator whatever a handler says (exactly the ones the serve-mode document marks), and the most specific handler decides.
import { STUDIO_OPERATIONS, studioOpenApiDocument } from "@omega/studio-protocol";
import { describe, expect, it } from "vitest";
import { decideServeRequest, SERVE_ACTION_TABLE, SERVE_ALLOW_ALL, serveActionOf, serveHostIsLoopback, serveLoopbackPriceAllowance, serveOperatorOnlyRefusal, serveRefusalOf, type ServeAuthRequest } from "./actions.js";

/**
 * The Studio operations only the deployment's operator can call under serve (node source, setting or forgetting session
 * model keys, Try this call, deploy, samples, stopping, resuming and erasing the deployment). Reading which providers have a credential, and an entry's model need, are reads.
 */
const SERVE_OPERATOR_ONLY = [
  "getNodeSource", "saveNodeSource", "undoNodeSource", "addTeamMember", "setModelKey", "forgetModelKey",
  "tryRunCall", "getRunCallTry", "getSamples", "createSample", "getDeploy", "startDeploy", "getDeployToken", "streamDevOutput", "letRunsFinish",
  "listSocietyReviews", "decideSocietyReview", "streamSwarmBoard",
  "stopDeployment", "resumeDeployment", "eraseDeploymentData", "listProjectMemoryRecords", "listProjectMemoryBlocks", "eraseProjectMemory", "getChatSessionTranscript"
].sort();

const request = (operationId: string): ServeAuthRequest => ({
  ...serveActionOf(operationId)!, operationId, method: "GET", pathname: "/x", principal: { kind: "token" }
});

describe("the auth action table", () => {
  it("offers setPrice and removePrice under serve as the distinct prices:write action: refused with a setup hint without a handler, decided by the most specific handler otherwise", async () => {
    const deny = { allow: false, status: 403, reason: "prices are read-only here" } as const;
    for (const id of ["setPrice", "removePrice"]) {
      expect(serveRefusalOf(id), id).toBeUndefined();
      expect(serveActionOf(id), id).toEqual({ resource: "prices", action: "write" });
      // Deny by default: no handler (not even an implicit allow) opens a price write.
      const none = await decideServeRequest(SERVE_ALLOW_ALL, request(id));
      expect(none, id).toMatchObject({ allow: false, status: 403 });
      expect(String((none as { reason?: string }).reason), id).toMatch(/prices:write/);
      expect(String((none as { reason?: string }).reason), id).not.toContain("\n");
      expect(await decideServeRequest({ "prices:write": () => ({ allow: true }) }, request(id)), id).toEqual({ allow: true });
      // A broad `*` allow does not decide a price write: it is not a grant (see the test below).
      expect(await decideServeRequest({ "*": () => ({ allow: true }) }, request(id)), id).toMatchObject({ allow: false, status: 403 });
      expect(await decideServeRequest({ prices: () => ({ allow: true }) }, request(id)), id).toEqual({ allow: true });
      // The old key does not decide it: server:update never reaches a price write.
      expect(await decideServeRequest({ "server:update": () => ({ allow: true }) }, request(id)), id).toMatchObject({ allow: false });
      expect(await decideServeRequest({ "prices:write": () => deny, "*": () => ({ allow: true }) }, request(id)), id).toEqual(deny);
    }
  });

  it("a `*` allow handler does not grant price writes", async () => {
    const allow = () => ({ allow: true }) as const;
    for (const id of ["setPrice", "removePrice"]) {
      const answer = await decideServeRequest({ "*": allow }, request(id));
      expect(answer, id).toMatchObject({ allow: false, status: 403 });
      expect(String((answer as { reason?: string }).reason), id).toMatch(/prices:write/);
      // Other resources are still decided by `*`.
      expect(await decideServeRequest({ "*": allow }, request("getRun")), id).toEqual({ allow: true });
      // Only prices:write, then prices, grant it.
      expect(await decideServeRequest({ "*": allow, "prices:write": allow }, request(id)), id).toEqual({ allow: true });
      expect(await decideServeRequest({ "*": allow, prices: allow }, request(id)), id).toEqual({ allow: true });
    }
  });

  it("serveHostIsLoopback recognises loopback forms and refuses public ones", () => {
    const loopback = ["localhost", "127.0.0.1", "127.1.2.3", "::1", "::ffff:127.0.0.1"];
    // `[::1]` (bracketed) is not a bind address Node accepts, and `0:0:0:0:0:0:0:1` is not matched: both answer false (deny by default).
    const notLoopback = ["0.0.0.0", "::", "[::1]", "127.0.0.1.evil", "127.0.0.256", "example.com", "0:0:0:0:0:0:0:1", "", "10.0.0.1"];
    for (const host of loopback) expect(serveHostIsLoopback(host), host).toBe(true);
    for (const host of notLoopback) expect(serveHostIsLoopback(host), host).toBe(false);
  });

  it("Host: localhost from a non-loopback peer is refused (403)", () => {
    // The decision reads the socket's address, never the Host header or the URL.
    expect(serveLoopbackPriceAllowance("127.0.0.1", { remoteAddress: "10.0.0.5" }, { host: "localhost" })).toBe(false);
    expect(serveLoopbackPriceAllowance("127.0.0.1", { remoteAddress: "203.0.113.9" }, { host: "127.0.0.1:8080" })).toBe(false);
    expect(serveLoopbackPriceAllowance("127.0.0.1", {}, {})).toBe(false);
  });

  it("the loopback allowance needs a loopback listen address, a loopback socket peer and no forwarding header", () => {
    const peers = ["127.0.0.1", "127.3.4.5", "::1", "::ffff:127.0.0.1"];
    for (const remoteAddress of peers) expect(serveLoopbackPriceAllowance("127.0.0.1", { remoteAddress }, { host: "example.com" }), remoteAddress).toBe(true);
    for (const host of ["0.0.0.0", "::", "10.0.0.5", "example.com"]) expect(serveLoopbackPriceAllowance(host, { remoteAddress: "127.0.0.1" }, {}), host).toBe(false);
    for (const name of ["forwarded", "x-forwarded-for", "x-forwarded-host", "x-real-ip", "via"]) {
      expect(serveLoopbackPriceAllowance("::1", { remoteAddress: "::1" }, { [name]: "" }), name).toBe(false);
    }
  });

  it("classifies every operation of the protocol, and names none that does not exist", () => {
    const ids = STUDIO_OPERATIONS.map((operation) => operation.operationId);
    expect(ids.filter((id) => serveActionOf(id) === undefined)).toEqual([]);
    expect(Object.keys(SERVE_ACTION_TABLE).filter((id) => !ids.includes(id))).toEqual([]);
  });

  it("reads a run's file under runs:read, like the run itself, and a policy denying it answers 403", async () => {
    expect(serveActionOf("getRunFile")).toEqual({ resource: "runs", action: "read" });
    expect(serveActionOf("getRunFile")).toEqual(serveActionOf("getRun"));
    const answer = await decideServeRequest({ "*": () => ({ allow: false, status: 403, reason: "no" }) }, request("getRunFile"));
    expect(answer).toMatchObject({ allow: false, status: 403 });
  });

  it("calls a run start on a thread create_run, as LangSmith's custom auth does, and run presets assistants", () => {
    expect(serveActionOf("createThreadRun")).toEqual({ resource: "threads", action: "create_run" });
    expect(serveActionOf("activatePresetVersion")).toEqual({ resource: "assistants", action: "update" });
    expect(serveActionOf("updatePreset")).toEqual({ resource: "assistants", action: "update" });
    expect(serveActionOf("cancelRun")).toEqual({ resource: "runs", action: "cancel" });
    expect(serveActionOf("steerRun")).toEqual({ resource: "runs", action: "cancel" });
  });

  it("reads the subgraphs of an entry under entries:read, and a policy denying it answers 403", async () => {
    for (const id of ["getEntrySubgraphs", "getEntrySubgraph"]) {
      expect(serveActionOf(id)).toEqual({ resource: "entries", action: "read" });
      expect(serveActionOf(id)).toEqual(serveActionOf("getEntrySchemas"));
      const denied = await decideServeRequest({ "entries:read": () => ({ allow: false, status: 403, reason: "no" }) as const }, request(id));
      expect(denied).toEqual({ allow: false, status: 403, reason: "no" });
    }
  });

  it("allows every operation omega serve offers until a handler is set (allow-all), except price writes, which need a prices:write handler", async () => {
    for (const operation of STUDIO_OPERATIONS.filter((item) => item.operationId !== "setPrice" && item.operationId !== "removePrice")) {
      expect(await decideServeRequest(SERVE_ALLOW_ALL, request(operation.operationId))).toEqual({ allow: true });
    }
  });

  it("refuses no operation outright: omega serve offers every one, and the operator-only ones go to the handlers for the operator", async () => {
    expect(Object.keys(SERVE_ACTION_TABLE).filter((id) => serveRefusalOf(id) !== undefined)).toEqual([]);
    const tableOperatorOnly = Object.keys(SERVE_ACTION_TABLE).filter((id) => SERVE_ACTION_TABLE[id]!.operatorOnly === true).sort();
    expect(tableOperatorOnly).toEqual(SERVE_OPERATOR_ONLY);
    const allowAll = { "*": () => ({ allow: true }) as const };
    for (const id of SERVE_OPERATOR_ONLY) {
      expect(await decideServeRequest(allowAll, request(id)), id).toEqual({ allow: true });
      expect(await decideServeRequest(allowAll, { ...request(id), principal: { kind: "user", id: "u" } }), id)
        .toEqual({ allow: false, status: 403, reason: "Only the deployment's operator can do this; app users cannot." });
    }
  });

  it("reads table rows by own entries only: an inherited name is no operation and no row", () => {
    for (const name of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
      expect(serveActionOf(name), name).toBeUndefined();
      expect(serveRefusalOf(name), name).toBeUndefined();
      expect(serveOperatorOnlyRefusal(name, { kind: "user", id: "u" }), name).toBeUndefined();
    }
  });

  it("marks exactly the operator-only operations in the serve-mode OpenAPI document, and no operation refused", () => {
    const paths = studioOpenApiDocument({ mode: "serve" }).paths as Record<string, Record<string, Record<string, unknown>>>;
    const operations = Object.values(paths).flatMap((methods) => Object.values(methods));
    expect(operations.filter((operation) => operation["x-omega-serve-operator-only"] === true).map((operation) => String(operation.operationId)).sort()).toEqual(SERVE_OPERATOR_ONLY);
    expect(operations.filter((operation) => operation["x-omega-serve-refused"] === true)).toEqual([]);
  });

  it("classifies what a deployed agent runs on: interrupts and receipts, the change stream, a run's calls and trace", () => {
    expect(serveActionOf("listInterrupts")).toEqual({ resource: "runs", action: "search" });
    expect(serveActionOf("streamInterrupts")).toEqual({ resource: "runs", action: "stream" });
    expect(serveActionOf("resolveInterrupt")).toEqual({ resource: "runs", action: "update" });
    expect(serveActionOf("listReceipts")).toEqual({ resource: "receipts", action: "search" });
    expect(serveActionOf("verifyReceipts")).toEqual({ resource: "receipts", action: "read" });
    expect(serveActionOf("streamChanges")).toEqual({ resource: "runs", action: "stream" });
    expect(serveActionOf("forkRun")).toEqual({ resource: "runs", action: "create" });
    expect(serveActionOf("copyThread")).toEqual({ resource: "threads", action: "create" });
    expect(serveActionOf("getRunTraceTree")).toEqual({ resource: "runs", action: "read" });
    expect(serveActionOf("putRunBreakpoints")).toEqual({ resource: "runs", action: "update" });
    expect(serveRefusalOf("streamDev")).toBeUndefined();
  });

  it("asks the most specific handler: resource:action, then resource, then *", async () => {
    const seen: string[] = [];
    const handlers = {
      "threads:delete": () => { seen.push("threads:delete"); return { allow: false, status: 404, reason: "not yours" } as const; },
      threads: () => { seen.push("threads"); return { allow: true } as const; },
      "*": () => { seen.push("*"); return { allow: false, status: 403, reason: "no" } as const; }
    };
    expect(await decideServeRequest(handlers, request("deleteThread"))).toEqual({ allow: false, status: 404, reason: "not yours" });
    expect(await decideServeRequest(handlers, request("getThread"))).toEqual({ allow: true });
    expect(await decideServeRequest(handlers, request("listRuns"))).toEqual({ allow: false, status: 403, reason: "no" });
    expect(seen).toEqual(["threads:delete", "threads", "*"]);
  });
});
