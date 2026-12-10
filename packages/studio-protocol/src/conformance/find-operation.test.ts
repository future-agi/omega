// findOperation picks the operation a request path names; a RegExp.prototype method replaced after load must not choose it.
import { afterEach, describe, expect, it } from "vitest";
import { findOperation } from "./shape-suite.js";

const original = RegExp.prototype.test;
afterEach(() => { RegExp.prototype.test = original; });

describe("findOperation", () => {
  it("matches a path against each operation's own template", () => {
    expect(findOperation("get", "/studio/v1/runs/r1/files/0")?.operationId).toBe("getRunFile");
    expect(findOperation("get", "/studio/v1/runs/r1/files/")?.operationId).toBe("getRunFile");
    expect(findOperation("get", "/studio/v1/runs/r1?x=1")?.operationId).toBe("getRun");
    expect(findOperation("get", "/studio/v1/runs/r1/files/0/extra")).toBeUndefined();
  });

  it("answers the same when RegExp.prototype.test is replaced after this module loaded", () => {
    RegExp.prototype.test = () => true;
    expect(findOperation("get", "/studio/v1/runs/r1/files/0")?.operationId).toBe("getRunFile");
    expect(findOperation("get", "/studio/v1/runs/r1/files/0/extra")).toBeUndefined();
    RegExp.prototype.test = () => false;
    expect(findOperation("get", "/studio/v1/runs/r1/files/0")?.operationId).toBe("getRunFile");
    expect(findOperation("get", "/studio/v1/runs/r1")?.operationId).toBe("getRun");
  });
});
