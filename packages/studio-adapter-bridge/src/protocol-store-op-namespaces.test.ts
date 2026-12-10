// The unified store operation's namespace-listing reply is checked against the request's match conditions, label by
// label, as a search reply is checked against its prefix: a lax SDK matcher cannot widen a caller's scope.
import { describe, expect, it } from "vitest";
import { parseStoreOp, type BridgeStoreOpRequest } from "./protocol.js";

const request = (extra: object): BridgeStoreOpRequest & { readonly entryId: string } =>
  ({ op: "namespaces", entryId: "agent", limit: 10, offset: 0, ...extra }) as never;
const reply = (namespaces: string[][]) => ({ entryId: "agent", result: { namespaces } });

describe("parseStoreOp namespace listing", () => {
  it("accepts namespaces that match the prefix label by label", () => {
    expect(parseStoreOp(reply([["users", "u1"], ["users", "u1", "notes"]]), request({ prefix: ["users", "u1"] })).status).toBe("ok");
  });
  it("refuses a namespace whose label only starts with the prefix label (u10 is not u1)", () => {
    expect(parseStoreOp(reply([["users", "u10"]]), request({ prefix: ["users", "u1"] })).status).toBe("invalid");
  });
  it("refuses labels that a SQL wildcard would have matched", () => {
    for (const label of ["u%", "u_"]) expect(parseStoreOp(reply([["users", label]]), request({ prefix: ["users", "u1"] })).status).toBe("invalid");
  });
  it("lets * match any one label", () => {
    expect(parseStoreOp(reply([["users", "a"], ["users", "b"]]), request({ prefix: ["users", "*"] })).status).toBe("ok");
  });
  it("refuses a namespace deeper than maxDepth, or one that misses the suffix", () => {
    expect(parseStoreOp(reply([["a", "b", "c"]]), request({ maxDepth: 2 })).status).toBe("invalid");
    expect(parseStoreOp(reply([["a", "b"]]), request({ suffix: ["c"] })).status).toBe("invalid");
  });
});
