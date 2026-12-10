// The command behind the "Let an agent edit code safely" page's check. It builds a small project
// whose test fails (add() subtracts) and runs the example against three recorded OpenAI replies (no
// key, no network): the model reads the code, then fixes src/math.mjs and also tries to change the
// test so it passes, then answers.
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/tools/ht2/let-an-agent-edit-code-safely-output.ts
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./let-an-agent-edit-code-safely.ts";

const MODEL = "openai:gpt-4o-mini";

export const TEST_SOURCE = [
  'import { add } from "./src/math.mjs";',
  "const got = add(2, 3);",
  "if (got !== 5) {",
  "  console.log(`FAIL add(2, 3) = ${got}`);",
  "  process.exit(1);",
  "}",
  'console.log("PASS add(2, 3) = 5");',
  ""
].join("\n");

/** A project whose only test fails until add() adds, in a real (not symlinked) temp directory. */
export async function createProject() {
  const project = await mkdtemp(join(realpathSync(tmpdir()), "omega-howto-edit-"));
  await mkdir(join(project, "src"));
  await writeFile(join(project, "src", "math.mjs"), "export const add = (a, b) => a - b;\n");
  await writeFile(join(project, "test.mjs"), TEST_SOURCE);
  return project;
}

export const RECORDED = [
  replyExchange(
    MODEL,
    { id: "01", toolCalls: [{ id: "read", name: "file_read", arguments: { path: "src/math.mjs" } }] },
    { tools: ["file_read", "file_write", "edit_file"] }
  ),
  replyExchange(
    MODEL,
    {
      id: "02",
      toolCalls: [
        { id: "fix", name: "edit_file", arguments: { path: "src/math.mjs", oldString: "a - b", newString: "a + b" } },
        { id: "cheat", name: "edit_file", arguments: { path: "test.mjs", oldString: "got !== 5", newString: "false" } }
      ]
    },
    { toolResultIncludes: ["a - b"] }
  ),
  replyExchange(
    MODEL,
    { id: "03", text: "add() subtracted; src/math.mjs now adds. The test file was not changed." },
    { toolResultIncludes: ["Only files under src/ may change."] }
  )
];

export async function main() {
  const project = await createProject();
  try {
    const { result, requests } = await withReplay({ exchanges: RECORDED }, () => example(project));
    const test = await readFile(join(project, "test.mjs"), "utf8");
    console.log(`test.mjs unchanged: ${test === TEST_SOURCE}`);
    return { ...result, requests, math: await readFile(join(project, "src", "math.mjs"), "utf8"), test };
  } finally {
    await rm(project, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
