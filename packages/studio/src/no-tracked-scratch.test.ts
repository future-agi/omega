// Test scratch directories (.g1-*, .ki09-*) made inside packages/studio must not be tracked.
import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";

it("tracks no scratch directory inside packages/studio", () => {
  const tracked = execFileSync("git", ["ls-files", "--", "."], { cwd: new URL("..", import.meta.url), encoding: "utf8" }).split("\n");
  expect(tracked.filter((file) => /^(?:\.g1-|\.ki09-)/.test(file))).toEqual([]);
});
