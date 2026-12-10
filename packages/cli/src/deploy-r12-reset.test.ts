import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReleaseCommandFailed, type LocalDockerDeployOptions, type LocalResetSettingsPreviewOptions } from "@omega/agent-server";
import { deployCommand, deployHelp, parseDeployArgs } from "./deploy-command.js";
import { localDeployHelp } from "./deploy-command-help.js";
import { watchLocalDeploy, type WatchDeployResult } from "./deploy-watch.js";

const mocks = vi.hoisted(() => ({ preview: vi.fn(), deploy: vi.fn(), liveEnv: vi.fn(), proven: vi.fn() }));
vi.mock("@omega/agent-server", async (actual) => ({
  ...await actual<typeof import("@omega/agent-server")>(), previewLocalResetSettings: mocks.preview,
  deployLocalDocker: mocks.deploy, localDockerEnv: mocks.liveEnv, revisionNamesProvenHere: mocks.proven
}));

const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));
const LIMITS = "; the memory and cpu limits are kept";
const NO_DROP = "--reset-settings: nothing to drop (no setting set with env set would be dropped).";
let root: string, args: string[];

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-r12-reset-"));
  const project = path.join(root, "project's folder");
  cpSync(FIXTURE, project, { recursive: true });
  args = ["--local-docker", "--project", project, "--name", "sample", "--reset-settings"];
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.proven.mockResolvedValue(true);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function capture(env: NodeJS.ProcessEnv = {}, isTty = false) {
  const out: string[] = [], err: string[] = [];
  const confirm = vi.fn();
  return { out, err, confirm, io: { print: (line: string) => out.push(line), printError: (line: string) => err.push(line), env, isTty, confirm } };
}

function selected(settings: Record<string, string>, keptLimits = LIMITS) {
  return { kind: "settings", settings: Object.entries(settings), fromRevision: 18, keptLimits } as const;
}

function readCommand(line: string) {
  const command = line.slice(line.indexOf("omega deploy "));
  const words = execFileSync("/bin/sh", ["-c", `omega() { printf '%s\\0' "$@"; }; ${command}`], { encoding: "utf8" }).split("\0").slice(0, -1);
  expect(words.shift()).toBe("deploy");
  return words;
}

const deployed = { name: "sample", revision: 19, previousRevision: 18, url: "http://127.0.0.1:44001", port: 44001,
  container: "sample-r19", image: "sample:r19", tokenFile: "/tmp/token", volume: "sample-data", studioUrl: null, entries: [] };

function recordSecret() {
  mocks.liveEnv.mockResolvedValue({ live: true, recorded: true, revision: 18, secrets: ["API_KEY"], env: {} });
}

describe("local reset confirmation", () => {
  it.each([
    [{ FEATURE: "on" }, "FEATURE (set, 2 chars)", "it"],
    [{ FEATURE: "on", LOG_LEVEL: "info" }, "FEATURE (set, 2 chars) and LOG_LEVEL=info", "them"],
    [{ A: "1", B: "2", C: "3" }, "A (set, 1 char), B (set, 1 char) and C (set, 1 char)", "them"]
  ] as const)("previews %s and gives two commands that parse back", async (settings, list, pronoun) => {
    mocks.preview.mockResolvedValue(selected(settings));
    const run = capture({}, true);
    const command = [...args, "--env=UNRELATED=a'b $(printf injected)"];
    expect(await deployCommand(command, run.io)).toBe(2);
    expect(run.out).toEqual([]);
    expect(run.confirm).not.toHaveBeenCalled();
    expect(mocks.deploy).not.toHaveBeenCalled();
    const [reason, drop, keep, ...extra] = run.err.join("\n").split("\n");
    expect(reason).toBe(`--reset-settings would drop ${list} (set with env set on revision 18)${LIMITS}. Nothing was deployed.`);
    expect(drop).toMatch(new RegExp(`^To drop ${pronoun}: omega deploy `));
    expect(keep).toMatch(new RegExp(`^To keep ${pronoun}: omega deploy `));
    expect(extra).toEqual([]);
    expect(readCommand(drop!)).toEqual([...command, "--yes"]);
    expect(readCommand(keep!)).toEqual(command.filter((word) => word !== "--reset-settings"));
    expect(parseDeployArgs(readCommand(drop!), root, {})).toMatchObject({ resetSettings: true, yes: true });
    expect(parseDeployArgs(readCommand(keep!), root, {})).not.toHaveProperty("resetSettings");
  });

  it("keeps JSON stdout empty, shows other values as their length, redacts before clipping, and escapes control characters", async () => {
    const synthetic = "S".repeat(44), long = "x".repeat(41);
    mocks.preview.mockResolvedValue(selected({ FEATURE: synthetic, TZ: synthetic, LOG_LEVEL: long, NODE_ENV: "a\nb" }));
    const run = capture({ INPUT: synthetic });
    expect(await deployCommand([...args, "--json", "--secret", "INPUT"], run.io)).toBe(2);
    expect(run.out).toEqual([]);
    expect(run.err.join("\n")).toContain(`FEATURE (set, 44 chars), TZ=[redacted], LOG_LEVEL=${"x".repeat(40)}… and NODE_ENV=a\\u000ab`);
    expect(run.err.join("\n")).not.toContain(synthetic.slice(0, 40));
  });

  it("describes a damaged list or unproven revision without listing values", async () => {
    mocks.preview.mockResolvedValueOnce({ kind: "damaged", description: "every setting recorded as set with env set on revision 18 (the list was damaged, so none is named)", keptLimits: "; the cpu limit is kept" });
    const damaged = capture();
    expect(await deployCommand([...args, "--memory", "1g"], damaged.io)).toBe(2);
    expect(damaged.err.join("\n").split("\n")[0]).toBe("--reset-settings would drop every setting recorded as set with env set on revision 18 (the list was damaged, so none is named); the cpu limit is kept. Nothing was deployed.");
    mocks.preview.mockResolvedValueOnce({ kind: "unproven", fromRevision: 18, keptLimits: "" });
    const unproven = capture();
    expect(await deployCommand([...args, "--memory", "1g", "--cpus", "1"], unproven.io)).toBe(2);
    expect(unproven.err.join("\n").split("\n")[0]).toBe("--reset-settings would drop settings set with env set on revision 18 (the record is not proven to be this machine's). Nothing was deployed.");
    expect(mocks.deploy).not.toHaveBeenCalled();
  });

  it("combines the setting and secret refusals without an interactive question", async () => {
    mocks.preview.mockResolvedValue(selected({ FEATURE: "on" }));
    recordSecret();
    const run = capture({}, true);
    expect(await deployCommand(args, run.io)).toBe(2);
    expect(run.out).toEqual([]);
    expect(run.confirm).not.toHaveBeenCalled();
    expect(mocks.deploy).not.toHaveBeenCalled();
    const [secret, setting, drop, keep, ...extra] = run.err.join("\n").split("\n");
    expect(secret).toBe("Revision 18 of sample has a secret this deploy does not pass: API_KEY. The new revision would run without it.");
    expect(setting).toBe(`--reset-settings would drop FEATURE (set, 2 chars) (set with env set on revision 18)${LIMITS}. Nothing was deployed.`);
    expect(drop).toMatch(/^To confirm both: /u);
    expect(keep).toMatch(/^To keep them: /u);
    expect(readCommand(drop!)).toEqual([...args, "--yes"]);
    expect(readCommand(keep!)).toEqual([...args.slice(0, -1), "--secret", "API_KEY"]);
    expect(extra).toEqual([]);
  });

  it("uses the merged project and flag settings and secret names for selection", async () => {
    writeFileSync(path.join(args[2]!, "langgraph.json"), JSON.stringify({ env: { FEATURE: "project" } }));
    mocks.preview.mockImplementation(async (options: LocalResetSettingsPreviewOptions) => selected(Object.fromEntries(
      Object.entries({ FEATURE: "on", LOG_LEVEL: "info", OTHER: "plain", LEFT: "value" })
        .filter(([key]) => !Object.hasOwn(options.env ?? {}, key) && !Object.hasOwn(options.secrets ?? {}, key)))));
    const run = capture({ OTHER: "synthetic-test-credential" });
    expect(await deployCommand([...args, "--env", "LOG_LEVEL=flag", "--secret", "OTHER"], run.io)).toBe(2);
    expect(mocks.preview).toHaveBeenCalledWith(expect.objectContaining({ env: { FEATURE: "project", LOG_LEVEL: "flag" }, secrets: { OTHER: "synthetic-test-credential" } }));
    expect(run.err.join("\n").split("\n")[0]).toBe(`--reset-settings would drop LEFT (set, 5 chars) (set with env set on revision 18)${LIMITS}. Nothing was deployed.`);
  });

  it("deploys with explicit confirmation and shows the deployer's progress", async () => {
    const line = "Dropping FEATURE because of --reset-settings; the memory and cpu limits are kept.";
    mocks.deploy.mockImplementation(async (options: LocalDockerDeployOptions) => { options.log?.(line); return deployed; });
    const run = capture();
    expect(await deployCommand([...args, "--yes"], run.io)).toBe(0);
    expect(run.out).toContain(`  ${line}`);
    expect(mocks.preview).not.toHaveBeenCalled();
    expect(mocks.deploy.mock.calls[0]![0]).toMatchObject({ resetSettings: true });
    expect(mocks.deploy.mock.calls[0]![0]).not.toHaveProperty("beforeResetSettings");
  });

  it("shows the no-op progress when the locked selector finds nothing to drop", async () => {
    mocks.deploy.mockImplementation(async (options: LocalDockerDeployOptions) => {
      await options.beforeResetSettings?.(undefined);
      options.log?.(NO_DROP);
      return deployed;
    });
    const run = capture();
    expect(await deployCommand(args, run.io)).toBe(0);
    expect(run.out).toContain(`  ${NO_DROP}`);
    expect(mocks.preview).toHaveBeenCalledOnce();
  });

  it("refuses a watched deploy in preflight without calling the deployer", async () => {
    mocks.preview.mockResolvedValue(selected({ FEATURE: "on" }));
    const run = capture();
    expect(await deployCommand([...args, "--watch"], run.io)).toBe(2);
    expect(run.out).toEqual([]);
    expect(mocks.deploy).not.toHaveBeenCalled();
    expect(run.err.join("\n")).toContain("--watch --yes");
  });

  it.each([[], ["--watch"], ["--json"]])("surfaces a locked refusal with flags %j and no stdout", async (...flags) => {
    mocks.deploy.mockImplementation(async (options: LocalDockerDeployOptions) => {
      await options.beforeResetSettings?.(selected({ FEATURE: "on" }));
      throw new Error("The locked reset check did not refuse");
    });
    const run = capture();
    expect(await deployCommand([...args, ...flags], run.io)).toBe(2);
    expect(run.out).toEqual([]);
    expect(run.err.join("\n")).toMatch(/^--reset-settings would drop FEATURE \(set, 2 chars\)/u);
    expect(mocks.deploy).toHaveBeenCalledOnce();
  });

  it("closes an active watcher with exit 2 when a later reset needs confirmation", async () => {
    const controller = new AbortController();
    let onChange!: (file: string) => void;
    let resolveRefusal!: (result: WatchDeployResult) => void;
    const refusal = new Promise<WatchDeployResult>((resolve) => { resolveRefusal = resolve; });
    const deploy = vi.fn<() => Promise<WatchDeployResult>>()
      .mockResolvedValueOnce({ ok: true, revision: 18, url: deployed.url }).mockReturnValueOnce(refusal);
    const close = vi.fn(), run = capture();
    vi.useFakeTimers();
    try {
      const done = watchLocalDeploy({ projectDir: root, deploy, signal: controller.signal, io: run.io,
        watch: (_, callback) => { onChange = callback; return { close }; } });
      await vi.advanceTimersByTimeAsync(0);
      onChange("agent.ts");
      await vi.advanceTimersByTimeAsync(300);
      expect(deploy).toHaveBeenCalledTimes(2);
      controller.abort();
      resolveRefusal({ ok: false, confirmationRequired: true });
      expect(await done).toBe(2);
      expect(close).toHaveBeenCalledOnce();
      expect(run.out.join("\n")).not.toContain("watch: stopped");
      expect(run.err).toEqual([]);
    } finally {
      controller.abort();
      vi.useRealTimers();
    }
  });

  it("omits confirmation from both release-failure retries so the preview runs again", async () => {
    recordSecret();
    mocks.deploy.mockRejectedValue(new ReleaseCommandFailed("Release command failed", {
      name: "sample", revision: 19, image: "sample:r19", exitCode: 3, timeoutS: 300, output: [], command: "exit 3"
    }));
    const run = capture();
    expect(await deployCommand([...args, "--yes", "--release-command", "exit 3"], run.io)).toBe(1);
    const retries = run.err.join("\n").split("\n").filter((line) => line.startsWith("  omega deploy --local-docker"));
    expect(retries).toHaveLength(2);
    mocks.preview.mockResolvedValue(selected({ FEATURE: "on" }));
    for (const retry of retries) {
      // The retry holds a placeholder for the corrected release command; it is filled in before the line is run.
      const argv = readCommand(retry).map((word) => word === "<corrected command>" ? "exit 0" : word);
      expect(argv).toContain("--reset-settings");
      expect(argv).not.toContain("--yes");
      const replay = capture({ API_KEY: "test-fixture-value" });
      expect(await deployCommand(argv, replay.io)).toBe(2);
      expect(replay.err.join("\n")).toContain("--reset-settings would drop FEATURE (set, 2 chars)");
    }
  });
});

describe("local deploy and port wording", () => {
  it("describes confirmation, limit inheritance and the current port within 100 columns", () => {
    const page = localDeployHelp();
    expect(page.replace(/\s+/gu, " ")).toContain("--port <n> the 127.0.0.1 port (default: the current one, else a free one); kept by env set, scale, rollback");
    expect(page.replace(/\s+/gu, " ")).toContain("--reset-settings drop the settings set with env set; shows them and needs --yes; limits are kept");
    expect(page.replace(/\s+/gu, " ")).toContain("--yes confirm dropping a recorded secret, or the settings --reset-settings drops");
    expect(page.replace(/\s+/gu, " ")).toContain("Later deploys keep --memory, --cpus and the settings set with env set; --reset-settings drops those settings (it lists them first and needs --yes).");
    expect(deployHelp().replace(/\s+/gu, " ")).toMatch(/--reset-settings --local-docker: .*?lists them and needs --yes/u);
    for (const line of page.split("\n")) expect(line.length, line).toBeLessThanOrEqual(100);
  });

  it.each([
    ["env set", ["env", "set", "LOG_LEVEL=info"]], ["env unset", ["env", "unset", "LOG_LEVEL"]],
    ["scale", ["scale", "--memory", "1g"]], ["rollback", ["rollback", "17"]]
  ] as const)("explains that %s keeps the deployment's port", async (command, words) => {
    const argv = [...words, "--local-docker", "--name", "sample", "--yes"];
    const run = capture();
    expect(await deployCommand([...argv, "--port=1"], run.io)).toBe(2);
    expect(run.out).toEqual([]);
    expect(run.err.join("\n")).toBe(`--port has no effect for omega deploy ${command}; nothing was changed. ${command} keeps the deployment's port; --port applies to omega deploy --local-docker. Run it without --port:\n  omega deploy ${argv.join(" ")}`);
  });
});
