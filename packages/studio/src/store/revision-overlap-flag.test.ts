// The one reader of OMEGA_DEPLOY_REVISION_OVERLAP. On by default; the value is trimmed and case-insensitive.
import { afterEach, describe, expect, it, vi } from "vitest";
import { revisionOverlapEnabled } from "./revision-work.js";

const NAME = "OMEGA_DEPLOY_REVISION_OVERLAP";
const lines = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.map((call) => String(call[0]));
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe("revisionOverlapEnabled", () => {
  it("unset is on", () => {
    expect(revisionOverlapEnabled({})).toBe(true);
    vi.stubEnv(NAME, undefined as unknown as string);
    expect(revisionOverlapEnabled()).toBe(true);
  });
  it("1, true, on and yes are on", () => {
    for (const value of ["1", "true", "on", "yes", " ON ", "True"]) expect(revisionOverlapEnabled({ [NAME]: value })).toBe(true);
  });
  it("=false turns it off", () => { expect(revisionOverlapEnabled({ [NAME]: "false" })).toBe(false); });
  it("=off turns it off", () => { expect(revisionOverlapEnabled({ [NAME]: "off" })).toBe(false); });
  it("=0 and =no turn it off", () => {
    expect(revisionOverlapEnabled({ [NAME]: "0" })).toBe(false);
    expect(revisionOverlapEnabled({ [NAME]: "no" })).toBe(false);
  });
  it("= FALSE  (spaces, caps) turns it off", () => {
    expect(revisionOverlapEnabled({ [NAME]: " FALSE  " })).toBe(false);
    expect(revisionOverlapEnabled({ [NAME]: "  Off" })).toBe(false);
  });
  it("an unrecognised value turns it off and logs one line without the value", () => {
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const secret = "sentinel-value-7c1e";
    expect(revisionOverlapEnabled({ [NAME]: secret })).toBe(false);
    expect(revisionOverlapEnabled({ [NAME]: secret })).toBe(false);
    const written = lines(write);
    expect(written).toHaveLength(1);
    expect(written[0]).toContain(NAME);
    expect(written[0]).not.toContain(secret);
    expect(written[0]!.trimEnd().split("\n")).toHaveLength(1);
  });
  it("the empty string is unrecognised: off", () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    expect(revisionOverlapEnabled({ [NAME]: "" })).toBe(false);
  });
});
