// forbiddenPaths refuses every operation on .env, file tools and commands alike; readOnlyPaths
// lets tests/ be read and run, and refuses writing or deleting it or starting a command inside it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./protected-paths.ts";

test("forbidden paths refuse everything; read-only paths refuse writes only", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await main(), [
    "readFile .env              Sandbox anti-leak policy forbids read of protected path: .env",
    "listFiles .env             Sandbox anti-leak policy forbids list of protected path: .env",
    "run cat .env               Sandbox anti-leak policy forbids command referencing protected path: .env",
    "readFile tests/grade.sh    ok",
    "writeFile tests/grade.sh   Sandbox anti-leak policy forbids write of read-only path: tests",
    "deleteFile tests/grade.sh  Sandbox anti-leak policy forbids write of read-only path: tests",
    "run sh tests/grade.sh      ok",
    "run ls in tests/           Sandbox anti-leak policy forbids exec of read-only path: tests"
  ]);
});
