// The code interpreter tool against a fake sandbox: no process, no network, no key.
import assert from "node:assert/strict";
import { test } from "node:test";
import { CodeInterpreterError, type ToolExecutionContext } from "@omega/core";
import { buildTool, fakeSandbox, main } from "./code-interpreter.js";

test("main returns stdout and the file the code saved, by path and size", async () => {
  const { artifacts, ...rest } = await main();
  assert.deepEqual(rest, { language: "python", exitCode: 0, stdout: "6\n", stderr: "", timedOut: false });
  assert.equal(artifacts.length, 1);
  const [file] = artifacts;
  assert.ok(file !== undefined && file.path.startsWith(".code-interpreter/out/run-") && file.path.endsWith("/total.txt"));
  assert.equal(file.bytes, null);
});

test("the tool is named code_interpreter and asks for approval by risk", () => {
  const tool = buildTool(fakeSandbox());
  assert.equal(tool.name, "code_interpreter");
  assert.deepEqual(tool.annotations?.approval, { mode: "on-risk", reason: "Runs code in the workspace." });
});

test("a language that is not configured is refused before anything runs", async () => {
  const sandbox = fakeSandbox();
  const tool = buildTool(sandbox);
  await assert.rejects(
    (async () => tool.execute({ code: "1", language: "javascript" }, { sandbox } as unknown as ToolExecutionContext))(),
    (error: unknown) => error instanceof CodeInterpreterError && error.code === "unsupported_language"
  );
});
