// "Let an agent edit code safely": the fix under src/ runs, the edit to the test is refused before it
// runs, the tests pass afterwards, and the two fences (the path rule and the sandbox root) each hold.
import assert from "node:assert/strict";
import { mkdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { runAgent } from "@omega/core";
import { MODELS } from "../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { createProject, main as output, TEST_SOURCE } from "./let-an-agent-edit-code-safely-output.ts";
import { editTools, main, onlyUnderSrc, projectSandbox } from "./let-an-agent-edit-code-safely.ts";

test("the check prints both decisions, the answer, the passing test and the untouched test file", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const run = await output();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "edit_file src/math.mjs: approved",
    "edit_file test.mjs: refused",
    "answer: add() subtracted; src/math.mjs now adds. The test file was not changed.",
    "node test.mjs: exit 0, PASS add(2, 3) = 5",
    "test.mjs unchanged: true"
  ]);
  assert.equal(run.math, "export const add = (a, b) => a + b;\n");
  assert.equal(run.test, TEST_SOURCE);
  assert.equal(run.testsPass, true);
  assert.deepEqual(run.result.toolResults.map((call) => [call.name, call.ok]), [
    ["file_read", true],
    ["edit_file", true],
    ["edit_file", false]
  ]);
  assert.equal(run.result.toolResults[2]!.error, "Only files under src/ may change.");
  assert.ok(run.requests[2]!.view.toolResults.some((r) => r.output.includes('"approval":"rejected"')));
});

test("the agent is offered three tools; only the two that write ask for approval", () => {
  assert.deepEqual(editTools.map((definition) => definition.name).sort(), ["edit_file", "file_read", "file_write"]);
  const mode = (name: string) => editTools.find((definition) => definition.name === name)!.annotations?.approval?.mode;
  assert.equal(mode("file_read"), "never");
  assert.equal(mode("edit_file"), "on-risk");
  assert.equal(mode("file_write"), "on-risk");
});

test("the path rule normalises before it decides", (t) => {
  t.mock.method(console, "log", () => {});
  const decide = (path: string) =>
    (onlyUnderSrc({ id: "a", toolName: "file_write", callId: "c", arguments: { path }, reason: "r" }, {} as never) as {
      approved: boolean;
    }).approved;
  assert.equal(decide("src/math.mjs"), true);
  assert.equal(decide("./src/util/strings.mjs"), true);
  assert.equal(decide("src/../test.mjs"), false);
  assert.equal(decide("../outside/src/x.mjs"), false);
  assert.equal(decide("/etc/src/x"), false);
  assert.equal(decide("package.json"), false);
});

test("the sandbox root still refuses a path outside the project that a handler approved", async () => {
  const project = await createProject();
  try {
    const exchanges = [
      replyExchange(MODELS.openai, {
        id: "01",
        toolCalls: [{ id: "w", name: "file_write", arguments: { path: "../outside.txt", content: "x" } }]
      }),
      replyExchange(MODELS.openai, { id: "02", text: "Done." })
    ];
    const { result } = await withReplay({ exchanges }, () =>
      runAgent(
        { name: "Writer", instructions: "Write.", model: MODELS.openai, tools: editTools },
        "Write ../outside.txt.",
        { sandboxFactory: () => projectSandbox(project), approveTool: () => ({ approved: true }) }
      )
    );
    assert.equal(result.toolResults[0]!.ok, false);
    assert.match(String(result.toolResults[0]!.error), /Sandbox path escapes root: \.\.\/outside\.txt/);
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});

for (const name of ["file_write", "edit_file"]) {
  for (const alias of ["file", "parent"]) {
    for (const target of ["tests", "config"]) {
      test(`${name} refuses a ${alias} alias from src into ${target} (H614-DHB-01)`, async (t) => {
        t.mock.method(console, "log", () => {});
        const project = await createProject();
        try {
          await mkdir(join(project, target));
          const destination = join(project, target, "protected.mjs");
          await writeFile(destination, "original bytes\n");
          await symlink(alias === "file" ? destination : join(project, target), join(project, "src", "alias"));
          const path = alias === "file" ? "src/alias" : "src/alias/protected.mjs";
          const args = name === "file_write"
            ? { path, content: "changed bytes\n" }
            : { path, oldString: "original", newString: "changed" };
          const exchanges = [
            replyExchange(MODELS.openai, { id: "alias-1", toolCalls: [{ id: "w", name, arguments: args }] }),
            replyExchange(MODELS.openai, { id: "alias-2", text: "Done." })
          ];
          const { result } = await withReplay({ exchanges }, () => runAgent(
            { name: "Writer", instructions: "Write.", model: MODELS.openai, tools: editTools },
            "Write through the alias.",
            { sandboxFactory: () => projectSandbox(project), approveTool: onlyUnderSrc }
          ));
          assert.equal(result.toolResults[0]!.ok, false);
          assert.equal(await readFile(destination, "utf8"), "original bytes\n");
        } finally { await rm(project, { recursive: true, force: true }); }
      });
    }
  }
}

test("neither text nor byte writes can use a symlinked src root", async () => {
  const project = await createProject();
  try {
    await rename(join(project, "src"), join(project, "config"));
    await symlink(join(project, "config"), join(project, "src"));
    const before = await readFile(join(project, "config", "math.mjs"), "utf8");
    const sandbox = projectSandbox(project);
    await assert.rejects(sandbox.writeFile("src/math.mjs", "changed"), /src directory must not be a symlink/);
    await assert.rejects(sandbox.writeFileBytes("src/math.mjs", new TextEncoder().encode("changed")), /src directory must not be a symlink/);
    assert.equal(await readFile(join(project, "config", "math.mjs"), "utf8"), before);
  } finally { await rm(project, { recursive: true, force: true }); }
});

test("main() reports testsPass", async (t) => {
  t.mock.method(console, "log", () => {});
  const project = await createProject();
  try {
    const { RECORDED } = await import("./let-an-agent-edit-code-safely-output.ts");
    const { result } = await withReplay({ exchanges: RECORDED }, () => main(project));
    assert.equal(result.testsPass, true);
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});
