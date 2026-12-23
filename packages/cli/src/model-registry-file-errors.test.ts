import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveBackendProvider } from "./backend-provider.js";
import { resolveChatStartupRuntime } from "./chat/startup-runtime.js";
import { refuseUnknownChatBackend } from "./chat-command/unknown-backend-refusal.js";
import { listedInBrokenRegistryFile } from "./connect/model-registry-problem.js";
import { resetModelRegistryCache } from "./connect/model-registry-overlay.js";
import { collectDoctorChecks } from "./doctor/doctor-command.js";
import { modelCatalogList } from "./model-catalog-list.js";
import { modelsRegistryCommand } from "./models-registry-command.js";

let root: string;
let home: string;
let project: string;
let env: NodeJS.ProcessEnv;
let globalFile: string;

const provider = { baseUrl: "http://127.0.0.1:18961/v1", auth: "none", defaultModel: "m1" };
/** A file with one good provider and one mistake elsewhere. */
const withMistake = JSON.stringify({
  providers: { acme: provider },
  compaction: { autoCompactPercent: 900 },
});
const MISTAKE = "compaction.autoCompactPercent: must be a whole number from 1 to 100";

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-registry-errors-"));
  home = path.join(root, "home");
  project = path.join(root, "project");
  globalFile = path.join(home, "models.json");
  mkdirSync(home, { recursive: true });
  mkdirSync(project, { recursive: true });
  env = { OMEGA_HOME: home, PATH: process.env.PATH ?? "", OMEGA_DOCTOR_BROWSER_PROBE: "off" };
  resetModelRegistryCache();
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  resetModelRegistryCache();
});

/** What each surface that refuses the name `acme` prints. */
const surfaces: Record<string, () => Promise<{ code: number | undefined; text: string }>> = {
  "omega chat --backend": async () => {
    let text = "";
    const stdout = { write: (chunk: string) => ((text += chunk), true) };
    const io = { env, workspace: project, stdout } as never;
    return { code: refuseUnknownChatBackend(["--backend", "acme"], io), text };
  },
  "omega chat <prompt> --backend": async () => {
    const io = { env, workspace: project, oneShot: true } as never;
    const start = await resolveChatStartupRuntime(["--backend", "acme"], io);
    return { code: start.ok ? 0 : 2, text: start.ok ? "" : start.message };
  },
  "omega run --backend": async () => {
    const resolved = await resolveBackendProvider(["--backend", "acme"], env);
    return resolved.ok
      ? { code: 0, text: "" }
      : { code: resolved.exitCode, text: resolved.message };
  },
  "omega models list --provider": async () => {
    let text = "";
    const stdout = { write: (chunk: string) => (text += chunk) };
    return { code: await modelCatalogList(["--provider", "acme"], { env, stdout } as never), text };
  },
  "omega models add --provider": async () => {
    let text = "";
    const stderr = { write: (chunk: string) => (text += chunk) };
    const args = ["add", "m2", "--provider", "acme", "--project"]; // into the other file, which has no mistake
    return { code: await modelsRegistryCommand(args, { env, cwd: project, stderr }), text };
  },
};

describe("a provider in a models.json that has a mistake", () => {
  for (const [name, run] of Object.entries(surfaces)) {
    it(`${name} names the file and the mistake`, async () => {
      writeFileSync(globalFile, withMistake);
      const { code, text } = await run();
      expect(code).toBe(2);
      expect(text).toContain(globalFile);
      expect(text).toContain('"acme" is in');
      expect(text).toContain(MISTAKE);
      expect(text).toContain("omega models validate");
    });

    it(`${name} says when the file cannot be parsed`, async () => {
      writeFileSync(globalFile, `${withMistake.slice(0, -1)},`);
      const { code, text } = await run();
      expect(code).toBe(2);
      expect(text).toContain(`Nothing in ${globalFile} applies until it is fixed: not valid JSON`);
    });
  }

  it("says nothing about a file whose mistake does not concern the name", async () => {
    writeFileSync(globalFile, JSON.stringify({ providers: { other: { ...provider, x: 1 } } }));
    for (const run of Object.values(surfaces)) expect((await run()).text).not.toContain(globalFile);
  });
});

describe("omega doctor and a models.json that has a mistake", () => {
  const row = () =>
    collectDoctorChecks(env, project).results.find((entry) => entry.id === "model-registry");

  it("warns, naming the file and the mistake, since chat starts without the file", () => {
    writeFileSync(globalFile, withMistake);
    expect(row()).toMatchObject({ status: "warn", group: "model" });
    expect(row()?.measured).toContain(globalFile);
    expect(row()?.measured).toContain(MISTAKE);
    expect(row()?.fixHint).toContain("omega models validate");
  });

  it("adds no row when there is nothing to report", () => {
    expect(row()).toBeUndefined();
    writeFileSync(globalFile, JSON.stringify({ providers: { acme: provider } }));
    expect(row()).toBeUndefined();
  });
});

describe("/model and a provider in a models.json that has a mistake", () => {
  it("names the file and the mistake for a provider it lists, and nothing for another name", () => {
    writeFileSync(globalFile, withMistake);
    expect(listedInBrokenRegistryFile("ACME", env)).toContain(MISTAKE);
    expect(listedInBrokenRegistryFile("gpt-5", env)).toBeUndefined();
    writeFileSync(globalFile, "{");
    expect(listedInBrokenRegistryFile("acme", env)).toBeUndefined();
  });
});
