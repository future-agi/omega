// A langgraph.json `env` dotenv file's values (the same data an inline map gives: `source.langgraphEnv`) are for the
// agent process of that entry only. The loader stages them: they are masked like every declared value, but they are
// never written to this process's own environment, so no other child, tool subprocess or later spawn inherits them.
// The loader and its bootstrap are the stand-ins of protected-project-loader-bridge.test.ts; the agent process is the
// real fake-bridge.mjs, which records the value of FAKE_LISTED it was given.
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { discoverStudioProject } from "../project/manifest.js";
import { createProtectedProjectLoaderForTest } from "./protected-project-loader.js";


vi.mock("./private-runtime-bridge.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./private-runtime-bridge.js")>(),
  lifecycleFor: () => ({
    assertLive: () => undefined,
    afterAwait: (_ticket: unknown, _states: unknown, pending: Promise<unknown>) => pending,
    view: () => ({ generationId: 1 }),
    ticketRequest: () => "langgraph-env-test"
  }),
  protectedImportsFor: () => ({ callProject: (_ticket: unknown, action: () => unknown) => action(), importFile: async () => { throw new Error("no import"); } })
}));

const FAKE = fileURLToPath(new URL("../../../studio-adapter-bridge/test/fake-bridge.mjs", import.meta.url));
const NAME = "FAKE_LISTED";
const DOTENV_VALUE = "dotenv-synthetic-value-0001";
const roots: string[] = [];
beforeEach(() => { vi.stubEnv("OMEGA_DEPLOY_NAME", ""); });
afterEach(async () => {
  vi.unstubAllEnvs();
  delete process.env[NAME];
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

/** Loads a project whose explicit bridge names FAKE_LISTED, with `langgraphEnv` as a dotenv file would give it. */
async function load(langgraphEnv: Record<string, string>, beforeImport = vi.fn(async (..._values: unknown[]) => undefined)) {
  const root = await mkdtemp(path.join(tmpdir(), "studio-langgraph-env-"));
  roots.push(root);
  await writeFile(path.join(root, "omega.studio.json"), JSON.stringify({
    name: "dotenv", entries: [], bridge: { command: [process.execPath, FAKE, "--mode", "serve", "--entries", JSON.stringify([{ id: "triage", state: "replay" }])], env: [NAME] }
  }));
  // The loader's boot environment is computed from the environment as the test has set it.
  const loader = createProtectedProjectLoaderForTest({} as never, { ...process.env });
  const loaded = await loader.load({} as never, { ...discoverStudioProject(root), langgraphEnv }, { beforeImport });
  const seen = JSON.parse(await readFile(path.join(root, ".omega", "bridge", "process", "env.json"), "utf8")) as { names: string[]; listed: string | null };
  return { loaded, seen, beforeImport };
}

describe("a langgraph.json dotenv file's values in the protected loader", () => {
  it("are not written to this process's environment, and an unrelated subprocess spawned after the load does not see them", async () => {
    await load({ [NAME]: DOTENV_VALUE });
    expect(Object.hasOwn(process.env, NAME), "the loading process's own environment").toBe(false);
    const child = spawnSync(process.execPath, ["-e", `process.stdout.write(process.env.${NAME} ?? "absent")`], { encoding: "utf8" });
    expect(child.stdout, "a subprocess spawned from this process").toBe("absent");
  });

  it("do not reach another entry's agent process that names the same variable: it gets the shell's value, or none", async () => {
    const none = await load({ [NAME]: DOTENV_VALUE });
    expect(none.seen.listed, "no shell value: nothing").toBeNull();
    vi.stubEnv(NAME, "shell-synthetic-value-0002");
    const shell = await load({ [NAME]: DOTENV_VALUE });
    expect(shell.seen.listed, "the shell wins, as everywhere").toBe("shell-synthetic-value-0002");
  });

  it("are announced for masking exactly as an inline map's are: as declared values and as exact values, before anything runs", async () => {
    const { beforeImport } = await load({ [NAME]: DOTENV_VALUE });
    expect(beforeImport).toHaveBeenCalled();
    for (const call of beforeImport.mock.calls) {
      expect(call[0], "declared secret values").toContain(DOTENV_VALUE);
      expect(call[1], "exact values").toContain(DOTENV_VALUE);
    }
  });
});
