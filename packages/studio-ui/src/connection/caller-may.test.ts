// A refusal that still comes back (403) is said in the role's words only where the server named this caller's list; on omega dev
// (no caller in info) or a server that names no list, there is no role to speak of, so the line says the server refused it.
import { StudioClientError, type StudioCaller, type StudioInfo } from "@omega/studio-protocol/client";
import { afterEach, describe, expect, it } from "vitest";
import { CALLER_REFUSED_REASON, isRefusalWords, refusedOnAttempt, SERVER_REFUSED_WORDS } from "./caller-may.js";
import { forgetRefusals, refusalsSeen } from "./refusals-seen.js";

const info = (caller: StudioCaller | null, server: StudioInfo["server"]["name"] = "omega serve"): StudioInfo => ({
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: server, version: "0.0.1" },
  project: { name: "support-desk", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: ["runs", "threads"],
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" }, docs: { openapi: null, html: null }, limits: { maxBodyBytes: 1024, outputTruncationBytes: false }, caller
});
const refused = new StudioClientError(403, "forbidden", "Runs are read-only for you");
afterEach(() => forgetRefusals());

describe("a refusal met on the attempt", () => {
  it("on omega dev, with no caller in info, says the server refused it, not a role", () => {
    const said = refusedOnAttempt(refused, "run", info(null, "omega dev"));
    expect(said).toBe("The server refused this: Runs are read-only for you.");
    expect(said?.startsWith(SERVER_REFUSED_WORDS)).toBe(true);
    expect(isRefusalWords(said)).toBe(true);
  });
  it("with a caller the server named no list for, says the server refused it too", () => {
    expect(refusedOnAttempt(refused, "threads:create", info({ name: "Ada", kind: "user" }))).toBe("The server refused this: Runs are read-only for you.");
  });
  it("with no info read yet, says the server refused it", () => {
    expect(refusedOnAttempt(refused, "run", undefined)).toBe("The server refused this: Runs are read-only for you.");
  });
  it("where the server named the caller's list, keeps the role's words", () => {
    const said = refusedOnAttempt(refused, "run", info({ name: "Ada", kind: "user", may: ["threads:create"] }));
    expect(said).toBe(CALLER_REFUSED_REASON.run);
    expect(isRefusalWords(said)).toBe(true);
  });
  it("keeps the server's reason for the caller popover either way, and says nothing for any other failure", () => {
    refusedOnAttempt(refused, "run", info(null, "omega dev"));
    expect(refusalsSeen()).toEqual([["run", "Runs are read-only for you."]]);
    expect(refusedOnAttempt(new StudioClientError(500, "internal", "Boom"), "run", undefined)).toBeUndefined();
  });
});
