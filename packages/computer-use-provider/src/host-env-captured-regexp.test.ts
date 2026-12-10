import { describe, expect, it } from "vitest";

import { checkHostEnvName } from "./host-env.js";

/**
 * The reserved-name check decides what reaches the host's own docker process, so a later change to `RegExp.prototype`
 * cannot answer it: the check uses the regular-expression method captured when the module loaded. The prototype is
 * replaced only around the call, and restored before any assertion, so the test framework's own matching is unaffected.
 */
function withReplacedRegExp(answer: boolean, call: () => void): unknown {
  const originalTest = RegExp.prototype.test;
  const originalExec = RegExp.prototype.exec;
  RegExp.prototype.test = () => answer;
  RegExp.prototype.exec = () => (answer ? Object.assign(["x"], { index: 0, input: "x" }) as RegExpExecArray : null);
  try {
    call();
    return undefined;
  } catch (error) {
    return error;
  } finally {
    RegExp.prototype.test = originalTest;
    RegExp.prototype.exec = originalExec;
  }
}

describe("checkHostEnvName with a replaced RegExp.prototype", () => {
  it("still refuses a reserved name when test and exec are replaced to answer no after the module loaded", () => {
    for (const name of ["DOCKER_HOST", "HTTPS_PROXY"]) {
      const error = withReplacedRegExp(false, () => checkHostEnvName(name));
      expect(error).toBeInstanceOf(Error);
      expect(String((error as Error).message)).toContain("reserved for the host's own docker process");
    }
  });

  it("still accepts an ordinary name when test and exec are replaced to answer yes", () => {
    expect(withReplacedRegExp(true, () => checkHostEnvName("WALK_MODE"))).toBeUndefined();
  });
});
