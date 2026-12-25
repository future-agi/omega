import { ModelStreamStalledError } from "@omega/core";
import { describe, expect, it } from "vitest";
import { VendorTrouble } from "./leave-troubled-vendor.js";

type Failure = number | "silent" | "silent after text" | "lost" | "cut after text";
const lost = (): Error =>
  Object.assign(new TypeError("fetch failed"), {
    cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
  });

const httpError = (status: number): Error =>
  Object.assign(new Error(`Model provider failed: ${status}`), { status });
const stalled = (): Error =>
  new ModelStreamStalledError({ phase: "idle", afterMs: 1, providerId: "a" });

/** Whether the call goes to the other vendor after each failure in turn. */
function leaves(failures: readonly Failure[], asks: boolean, once: boolean): readonly boolean[] {
  const trouble = new VendorTrouble();
  return failures.map((failure) => {
    const error =
      typeof failure === "number"
        ? httpError(failure)
        : failure.startsWith("silent")
          ? stalled()
          : lost();
    trouble.note(error);
    return trouble.leaves(error, String(failure).endsWith("after text"), asks, once);
  });
}

describe("when a call leaves a vendor in trouble", () => {
  it.each<[readonly Failure[], readonly boolean[]]>([
    [
      [429, "silent"],
      [false, true],
    ],
    [
      [500, "lost", "silent"],
      [false, false, false],
    ],
    [
      [529, "cut after text"],
      [false, true],
    ],
    [
      [503, "silent", "silent"],
      [false, false, false],
    ],
    [
      [502, "silent after text", "silent after text"],
      [false, false, true],
    ],
    [
      [504, "cut after text"],
      [false, true],
    ],
    [
      [503, 429, "silent"],
      [false, false, true],
    ],
    [
      ["silent", "lost", "cut after text"],
      [false, false, false],
    ],
    [
      [401, "silent"],
      [false, false],
    ],
  ])("%j: %j", (failures, expected) => {
    expect(leaves(failures, false, true)).toEqual(expected);
  });

  // A "no" to the paid route ends the message, so the question comes only where this vendor is not asked again.
  it.each<[readonly Failure[], boolean, readonly boolean[]]>([
    [[429, "silent", "silent"], true, [false, false, false]],
    [[429, "lost", "lost"], true, [false, false, false]],
    [[429, "silent after text", "silent after text"], true, [false, false, true]],
    [["silent after text", 429, "silent after text"], true, [false, false, false]],
    // With a number from the person a silence is repeated within it.
    [[429, "silent after text", "silent after text"], false, [false, false, false]],
    [[429, "cut after text"], false, [false, true]],
  ])("the person is asked to pay first, %j, once: %j: %j", (failures, once, expected) => {
    expect(leaves(failures, true, once)).toEqual(expected);
  });
});
