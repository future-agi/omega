import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";

// Cases of `omega eval`, members of a society and steps of a workflow each make their own model calls, so a wait per
// call would add up when no model server runs. Every `omega` command hardens the built-in prototypes.
it("an omega command sends a model call once, without a wait, when nothing listens at the address", async () => {
  const fixture = fileURLToPath(
    new URL("../test/model-refused-tries.fixture.mjs", import.meta.url),
  );
  const { stdout } = await promisify(execFile)(process.execPath, ["--import", "tsx", fixture]);
  const each = { codes: ["ECONNREFUSED", "ECONNREFUSED", "ECONNREFUSED"], tries: 3, waits: 0 };
  expect(JSON.parse(stdout)).toEqual({ own: each, default: each, native: each });
});
