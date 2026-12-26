// What `omega dev` says about agents that did not load holds no value of the project: not one of its env, not one of a file an
// agent imports, not one an error of its own code lists. The real start, worker and server: the terminal's lines (both kinds,
// and those of a reload), the page, the API and every file omega dev writes are searched for made-up values.
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { REDACTED_PLACEHOLDER } from "@omega/core";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import {
  signInGuardInstalled,
  signInGuardNodeOption,
} from "../../../../scripts/lib/no-sign-in-guard.mjs";
import { parseStudioDevArgs, startStudioDev, type StudioDevHandle } from "./dev-command.js";
import { projectLines } from "./dev-human-print.js";
import { printStudioDevStart } from "./dev-print.js";

// The real protected worker refuses every preload: take out only the test setup's own (as dev-terminal-embed.test.ts).
let guardedNodeOptions: string | undefined;
beforeAll(() => {
  guardedNodeOptions = process.env.NODE_OPTIONS;
  expect(signInGuardInstalled()).toBe(true);
  const guard: string = signInGuardNodeOption();
  if (guardedNodeOptions === guard) delete process.env.NODE_OPTIONS;
  else if (guardedNodeOptions?.endsWith(` ${guard}`))
    process.env.NODE_OPTIONS = guardedNodeOptions.slice(0, -guard.length - 1);
  else throw new Error("SETUP_FAILURE: expected the exact test sign-in guard preload suffix");
});
afterAll(() => {
  if (guardedNodeOptions === undefined) delete process.env.NODE_OPTIONS;
  else process.env.NODE_OPTIONS = guardedNodeOptions;
});

const VALUES = {
  env: "made-up-env-value-51c0",
  shell: "made-up-shell-value-88d2",
  json: "madeUpJsonValue3e7b",
  dotenv: "madeUpDotenvValue9a14",
};
const core = fileURLToPath(new URL("../../../core", import.meta.url));
const DESK =
  "export const workflow = { id: 'desk', name: 'Desk', nodes: [{ id: 'input', kind: 'input' }, { id: 'final', kind: 'output' }], edges: [{ id: 'e', source: 'input', target: 'final' }] };\n";
const OWN_LIST =
  "throw new Error(`Invalid environment variables:\\n  DESK_KEY: received ${process.env.DESK_KEY}\\n  DESK_SHELL: received ${process.env.DESK_SHELL}`);\n";
const FILES: Readonly<Record<string, string>> = {
  "package.json": '{ "type": "module" }',
  ".env": `DESK_KEY=${VALUES.env}\n`,
  "desk.mjs": DESK,
  "settings.js":
    'import settings from "./settings.json" with { type: "json" };\nexport const workflow = settings;\nconst a = \'not closed;\n',
  "settings.json": `{ "a": "k;@${VALUES.json}",\n"b": 1 }\n`,
  "local.js": 'import "./.env.local";\nexport const workflow = 1;\nconst a = \'not closed;\n',
  ".env.local": `A=1\n@${VALUES.dotenv}\nclass A {}\n`,
  "list.mjs": OWN_LIST,
  "account.mjs": "throw new Error(`no such account: ${process.env.DESK_KEY}`);\n",
  "flow.mjs":
    'import { defineWorkflow, inputStep, outputStep, workflowEdge } from "@omega/core";\nexport const workflow = defineWorkflow({ id: "w", name: "W", steps: [inputStep("input"), outputStep("out")], edges: [workflowEdge("input", process.env.DESK_KEY)] });\n',
};
const BROKEN = {
  settings: "settings.js",
  local: "local.js",
  list: "list.mjs",
  account: "account.mjs",
  flow: "flow.mjs",
};

let root: string | undefined;
let handle: StudioDevHandle | undefined;
afterEach(async () => {
  delete process.env.DESK_SHELL;
  await handle?.close().catch(() => undefined);
  if (root !== undefined) rmSync(root, { recursive: true, force: true });
});

function filesUnder(folder: string): string[] {
  return readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((item) => item.isFile())
    .map((item) => path.join(item.parentPath, item.name));
}
const valuesIn = (text: string): string[] =>
  Object.entries(VALUES).flatMap(([name, value]) => (text.includes(value) ? [name] : []));

it("shows no value in the terminal, the page, the API or a file it writes", async () => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-dev-load-error-")));
  mkdirSync(path.join(root, "node_modules/@omega"), { recursive: true });
  symlinkSync(core, path.join(root, "node_modules/@omega/core"), "dir");
  for (const [file, text] of Object.entries(FILES)) writeFileSync(path.join(root, file), text);
  writeFileSync(
    path.join(root, "omega.studio.json"),
    JSON.stringify({
      name: "desk",
      env: ".env",
      entries: Object.entries({ desk: "desk.mjs", ...BROKEN }).map(([id, file]) => ({
        id,
        kind: "workflow",
        module: `./${file}`,
        export: "workflow",
      })),
    }),
  );
  process.env.DESK_SHELL = VALUES.shell;
  const lines: string[] = [];
  const print = (line: string) => void lines.push(line);
  const args = parseStudioDevArgs(["--project", root, "--port", "0", "--no-open"], root, {});
  handle = await startStudioDev(args, { print });
  printStudioDevStart(handle.server, args.storePath, print);
  const inTerminal = projectLines(handle.worker.project, new Set(["desk"]));
  const said = (id: string) => inTerminal.find((line) => line.startsWith(`  ${id} did not load: `));

  // Each says what is wrong: the kind of the error and its line, never its text, or Omega's own reason for a wrong definition.
  for (const id of Object.keys(BROKEN)) expect(said(id), id).toBeDefined();
  expect(said("list")).toContain("failed: Error (./list.mjs:1). ");
  expect(said("account")).toContain("failed: Error (./account.mjs:1). ");
  expect(said("flow")).toContain(`Edge target "${REDACTED_PLACEHOLDER}" does not exist.`);

  expect(inTerminal.join("\n")).not.toContain("decorator");

  // A save that breaks the good one prints its error again.
  writeFileSync(path.join(root, "desk.mjs"), OWN_LIST + DESK);
  await handle.worker.reload(["desk.mjs"]);
  await expect
    .poll(() => lines.some((line) => line.startsWith("  desk did not load: ")), { timeout: 20_000 })
    .toBe(true);

  const get = async (route: string) => {
    const reply = await fetch(`${handle!.server.url}${route}`, {
      headers: { authorization: `Bearer ${handle!.server.token}` },
    });
    return reply.text();
  };
  const entries = await get("/studio/v1/entries");
  const ofOne = (
    await Promise.all(
      ["list", "account", "flow"].map((id) => get(`/studio/v1/entries/${id}/graph`)),
    )
  ).join("\n");
  expect(entries).toContain("Error (./list.mjs:1)");
  expect(ofOne).toContain("Error (./account.mjs:1)");
  expect([...lines, ...inTerminal, entries, ofOne].join("\n")).not.toMatch(
    /Invalid environment|no such account/,
  );
  expect({
    terminal: valuesIn([...lines, ...inTerminal].join("\n")),
    page: valuesIn(await get("/")),
    api: valuesIn(entries + ofOne + (await get("/studio/v1/info"))),
    files: filesUnder(path.join(root, ".omega")).filter(
      (file) => valuesIn(readFileSync(file, "latin1")).length > 0,
    ),
  }).toEqual({ terminal: [], page: [], api: [], files: [] });
}, 90_000);
