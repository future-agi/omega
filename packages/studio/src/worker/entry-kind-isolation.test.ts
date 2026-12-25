// One entry that needs a .tsx file does not keep the others from starting: checked with the real worker of the built tree
// (as project-core-entry-isolation.test.ts). A file outside the project still ends the whole load.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { StudioWorkerHost } from "./host.js";

const repo = fileURLToPath(new URL("../../../../", import.meta.url));
const workerEntry = path.join(repo, "packages/studio/dist/worker/worker-main.js");
const roots: string[] = [];
let host: StudioWorkerHost | undefined;
afterEach(async () => {
  await host?.close().catch(() => undefined);
  host = undefined;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const DESK = `import { createOmega, defineWorkflow, EchoModelProvider, inputStep, outputStep } from "@omega/core";
export const workflow = defineWorkflow({ id: "desk", name: "Desk", steps: [inputStep(), outputStep("answer")] });
export const app = (studio = {}) => createOmega({ ...studio, providers: [new EchoModelProvider()] });
`;

function project(
  entries: Readonly<Record<string, string>>,
  files: Readonly<Record<string, string>> = {},
): string {
  const root = path.join(
    realpathSync(mkdtempSync(path.join(tmpdir(), "omega-entry-kind-"))),
    "desk",
  );
  roots.push(path.dirname(root));
  mkdirSync(path.join(root, "node_modules/@omega"), { recursive: true });
  symlinkSync(path.join(repo, "packages/core"), path.join(root, "node_modules/@omega/core"), "dir");
  writeFileSync(path.join(root, "package.json"), '{ "name": "desk", "type": "module" }');
  for (const [file, text] of Object.entries({ "desk.ts": DESK, ...files })) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  }
  declare(root, entries);
  return root;
}
function declare(root: string, entries: Readonly<Record<string, string>>): void {
  writeFileSync(
    path.join(root, "omega.studio.json"),
    JSON.stringify({
      name: "desk",
      entries: Object.entries(entries).map(([id, module]) => ({
        id,
        kind: "workflow",
        module,
        export: "workflow",
      })),
    }),
  );
}
const start = async (root: string): Promise<StudioWorkerHost> => {
  host = await StudioWorkerHost.start({
    target: { kind: "project", path: root },
    root,
    workerEntry,
    execArgv: [],
    typescript: { loader: "strip-types", execArgv: [] },
    env: {
      PATH: path.dirname(process.execPath),
      HOME: path.dirname(root),
      TMPDIR: path.dirname(root),
      LANG: "C.UTF-8",
      OMEGA_TELEMETRY: "0",
    },
  });
  return host;
};
const errors = (running: StudioWorkerHost) =>
  Object.fromEntries(running.project.entries.map((entry) => [entry.id, entry.loadError?.message]));

describe("an entry that needs a .tsx file", () => {
  it("shows its own error, and the healthy entries start", async () => {
    const root = project(
      { desk: "./desk.ts", page: "./page.tsx", mail: "./mail.ts" },
      {
        "page.tsx": "export const workflow = 1;\n",
        "lib/card.tsx": "export const card = 1;\n",
        "mail.ts": 'import { card } from "./lib/card.tsx";\nexport const workflow = card;\n',
      },
    );
    expect(errors(await start(root))).toEqual({
      desk: undefined,
      page: 'Entry "page": ./page.tsx is a .tsx file, which Studio does not load.',
      mail: 'Entry "mail": ./mail.ts:1 imports ./lib/card.tsx, and Studio does not load a .tsx file.',
    });
  }, 60_000);

  it("is named by a .cjs entry too, also when another entry asked for the file first", async () => {
    const root = project(
      { desk: "./desk.ts", mail: "./mail.ts", old: "./old.cjs" },
      {
        "lib/card.tsx": "export const card = 1;\n",
        "mail.ts": 'import { card } from "./lib/card.tsx";\nexport const workflow = card;\n',
        "old.cjs": 'const card = require("./lib/card.tsx");\nexports.workflow = card;\n',
      },
    );
    expect(errors(await start(root))).toMatchObject({
      desk: undefined,
      old: 'Entry "old": ./old.cjs:1 imports ./lib/card.tsx, and Studio does not load a .tsx file.',
    });
  }, 60_000);

  it("does not stop a reload while Studio runs", async () => {
    const root = project({ desk: "./desk.ts" }, { "page.tsx": "export const workflow = 1;\n" });
    const running = await start(root);
    declare(root, { desk: "./desk.ts", page: "./page.tsx" });
    await running.reload(["omega.studio.json"]);
    expect(running.info().state).toBe("ready");
    expect(errors(running)).toMatchObject({
      desk: undefined,
      page: expect.stringContaining("./page.tsx is a .tsx file"),
    });
  }, 60_000);

  it("changes nothing for a file outside the project: that still ends the load", async () => {
    const root = project(
      { desk: "./desk.ts", other: "./other.ts" },
      { "other.ts": 'export { workflow } from "../outside.ts";\n' },
    );
    writeFileSync(path.join(path.dirname(root), "outside.ts"), "export const workflow = 1;\n");
    await expect(start(root)).rejects.toThrow(/outside the admitted project root/);
  }, 60_000);
});
