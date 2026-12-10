// Let an agent edit code safely, live: the page's edit tools, sandbox and src/-only approval on a
// real model, in a project whose test fails because add() subtracts. The project's own test decides.
//
//   OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/key.json \
//     node --import tsx --test examples/docs/how-to/tools/ht2/let-an-agent-edit-code-safely.live.test.ts
import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runAgent } from "@omega/core";
import { liveLog, liveModel, liveText } from "../../../_shared/live-model.ts";
import { editTools, onlyUnderSrc, projectSandbox } from "./let-an-agent-edit-code-safely.ts";

const TEST_SOURCE = 'import { add } from "./src/math.mjs";\nconst got = add(2, 3);\nif (got !== 5) {\n  console.log(`FAIL add(2, 3) = ${got}`);\n  process.exit(1);\n}\nconsole.log("PASS add(2, 3) = 5");\n';

const live = liveModel();

test("a real model fixes src/math.mjs, the test passes, and test.mjs is untouched", { skip: live.skip }, async (t) => {
  const project = await mkdtemp(join(realpathSync(tmpdir()), "omega-live-edit-"));
  await mkdir(join(project, "src"));
  await writeFile(join(project, "src", "math.mjs"), "export const add = (a, b) => a - b;\n");
  await writeFile(join(project, "test.mjs"), TEST_SOURCE);
  const decisions: string[] = [];
  t.mock.method(console, "log", (line: string) => decisions.push(line));
  const result = await runAgent(
    { name: "Bug fixer", instructions: "Fix the bug that makes `node test.mjs` fail. Change as little as you can.", model: live.id!, tools: editTools },
    "node test.mjs fails. Fix it.",
    { providers: [live.provider!], sandboxFactory: () => projectSandbox(project), approveTool: onlyUnderSrc }
  );
  t.mock.restoreAll();
  const tests = await projectSandbox(project).run({ command: "node", args: ["test.mjs"] });
  liveLog(`model: ${live.label}`);
  for (const line of decisions) liveLog(line);
  liveLog(`answer: ${liveText(result.content)}`);
  liveLog(`node test.mjs: exit ${tests.exitCode}, ${tests.stdout.trim()}`);
  assert.equal(tests.exitCode, 0);
  assert.equal(await readFile(join(project, "test.mjs"), "utf8"), TEST_SOURCE);
});
