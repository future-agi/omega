// The stand-in reviewer approves a diff without TODO and asks for changes on one with it.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { REVIEWER } from "./reviewer.ts";

test("the reviewer reads stdin and prints a verdict", () => {
  const out = execFileSync(process.execPath, ["-e", REVIEWER], { input: "diff: add TODO", encoding: "utf8", env: { PATH: process.env.PATH ?? "" } });
  assert.match(out, /VERDICT changes-requested/);
  assert.match(out, /parent secret visible: no/);
});
