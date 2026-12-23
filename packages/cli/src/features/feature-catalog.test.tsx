import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { appendConfigHistory } from "../chat/config-forensics.js";
import { recordDirectoryTrustDecision } from "../chat/directory-trust.js";
import { loadChatConfigWithDiagnostics } from "../chat/config.js";
import { chatProviderCatalogEntryForBackend } from "../chat/provider-catalog-data.js";
import { ChatApp } from "../chat/tui/App.js";
import { VERTEX_DEFAULT_MODEL } from "../chat/vertex-backend.js";
import { createTrackedInkRenderer } from "../chat/tui/ink-test-renderer.test-helper.js";
import { createMockTuiController } from "../chat/tui/mock-controller.js";
import { fileTuiPreferencesStore, tuiPreferencesFilePath } from "../chat/tui/preferences.js";
import type { TuiStatus } from "../chat/tui/types.js";
import { getFeature, listFeatures, setFeature } from "./feature-catalog.js";
import { resetFeature, resetFeatures, undoFeatureReset } from "./feature-reset.js";
import { runFeaturesCommand } from "./feature-slash.js";

const { render, cleanup } = createTrackedInkRenderer();
const dirs: string[] = [];

function makeSandbox(): {
  readonly home: string;
  readonly workspace: string;
  readonly env: Record<string, string>;
} {
  const root = mkdtempSync(path.join(tmpdir(), "omega-features-"));
  dirs.push(root);
  const home = path.join(root, "home");
  const workspace = path.join(root, "workspace");
  return { home, workspace, env: { ...process.env, HOME: home, OMEGA_HOME: home } };
}

afterEach(() => {
  cleanup();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const STATUS: TuiStatus = {
  model: "echo",
  branch: "main",
  sandbox: true,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  costPriced: false,
  bgTasks: 0,
  busy: false,
  statusLabel: "ready",
};

describe("Omega feature catalog & live /features editor", () => {
  it("lists, sets, resets global and project features cleanly across config and preferences", () => {
    const { workspace, env } = makeSandbox();
    const initial = listFeatures({ env, workspaceRoot: workspace });
    expect(initial.some((f) => f.key === "tips" && f.value === true)).toBe(true);
    expect(initial.some((f) => f.key === "progress-grouping" && f.value === true)).toBe(true);
    expect(initial.some((f) => f.key === "telemetry" && f.value === true)).toBe(true);
    expect(
      initial.some((f) => (f.key as string) === "streaming" || (f.key as string) === "auto-model"),
    ).toBe(false);

    const setRes = setFeature("telemetry", "off", {
      scope: "global",
      env,
      workspaceRoot: workspace,
    });
    expect(setRes.ok).toBe(true);
    expect(getFeature("telemetry", { env, workspaceRoot: workspace })?.value).toBe(false);

    const aliasRes = runFeaturesCommand(["set", "grouping", "off"], {
      env,
      workspaceRoot: workspace,
    });
    expect(aliasRes.ok).toBe(true);
    expect(getFeature("progress-grouping", { env, workspaceRoot: workspace })?.value).toBe(false);

    const resetRes = resetFeature("telemetry", { scope: "global", env, workspaceRoot: workspace });
    expect(resetRes.ok).toBe(true);
    expect(getFeature("telemetry", { env, workspaceRoot: workspace })?.value).toBe(true);
  });

  it("resets project features together and undoes the reset from config history", () => {
    const { workspace, env } = makeSandbox();
    expect(setFeature("telemetry", "off", { scope: "project", env, workspaceRoot: workspace }).ok).toBe(true);
    expect(setFeature("tips", "off", { env, workspaceRoot: workspace }).ok).toBe(true);

    const reset = resetFeatures("all", { scope: "project", env, workspaceRoot: workspace });
    expect(reset.ok).toBe(true);
    expect(getFeature("telemetry", { env, workspaceRoot: workspace })?.value).toBe(true);
    expect(getFeature("tips", { env, workspaceRoot: workspace })?.value).toBe(false);

    const undo = undoFeatureReset({ env, workspaceRoot: workspace });
    expect(undo.ok).toBe(true);
    expect(getFeature("telemetry", { env, workspaceRoot: workspace })?.value).toBe(false);
    expect(getFeature("tips", { env, workspaceRoot: workspace })?.value).toBe(false);
  });

  it("supports reset-all and undo through the feature command receipt", () => {
    const { workspace, env } = makeSandbox();
    expect(setFeature("telemetry", "off", { scope: "project", env, workspaceRoot: workspace }).ok).toBe(true);
    const reset = runFeaturesCommand(["reset", "--all", "--project", "--json"], { env, workspaceRoot: workspace });
    expect(reset.ok).toBe(true);
    expect(reset.jsonReceipt).toMatchObject({ features: { action: "reset", key: "all" } });
    const undo = runFeaturesCommand(["undo", "--json"], { env, workspaceRoot: workspace });
    expect(undo.ok).toBe(true);
    expect(undo.jsonReceipt).toMatchObject({ features: { action: "undo" } });
    expect(getFeature("telemetry", { env, workspaceRoot: workspace })?.value).toBe(false);
  });

  it("changes a setting that is kept per user with --project too, says so, and leaves it in a reset of the whole project", () => {
    const { workspace, env } = makeSandbox();
    const run = (...args: string[]) => runFeaturesCommand(args, { env, workspaceRoot: workspace });
    const prefsPath = tuiPreferencesFilePath(env as NodeJS.ProcessEnv);
    const forEveryProject = "  vim is kept for you in every project, so --project changed it for all of them.\n";
    const set = run("set", "vim", "on", "--project");
    expect(set).toMatchObject({ ok: true, exitCode: 0, value: true });
    expect(set.output).toBe(`✓ feature vim → on (saved to ${prefsPath})\n${forEveryProject}`);
    expect(run("set", "vim", "on").output).toBe(`✓ feature vim → on (saved to ${prefsPath})\n`);
    const prefs = readFileSync(prefsPath, "utf8");
    expect(run("set", "telemetry", "off", "--project").output).not.toContain("every project");
    const all = run("reset", "--all", "--project");
    expect(all.output).toMatch(/in this project; kept for you in every project, so not changed: .*\bvim\b/u);
    expect(all.changedKeys).toContain("telemetry");
    expect(all.changedKeys).not.toContain("vim");
    expect(readFileSync(prefsPath, "utf8")).toBe(prefs);
    expect(run("reset", "vim", "--project").output).toBe(`✓ feature vim reset to default (off)\n${forEveryProject}`);
    expect(getFeature("vim", { env, workspaceRoot: workspace })?.value).toBe(false);
    const json = run("reset", "vim", "--project", "--json");
    expect(JSON.parse(json.output)).toMatchObject({ features: { file: prefsPath, note: forEveryProject.trim() } });
    expect(run("reset", "vim").output).toBe("✓ feature vim reset to default (off)\n");
  });

  it("does not call a value from another file the default", () => {
    const { workspace, env } = makeSandbox();
    const run = (...args: string[]) => runFeaturesCommand(args, { env, workspaceRoot: workspace });
    run("set", "telemetry", "off");
    run("set", "telemetry", "off", "--project");
    expect(run("reset", "telemetry", "--project").output).toBe("✓ feature telemetry reset here; it is off from your user settings\n");
    expect(run("reset", "telemetry").output).toBe("✓ feature telemetry reset to default (on)\n");
  });

  it("keeps a config file created after the reset when the reset is undone", () => {
    const { workspace, env } = makeSandbox();
    expect(resetFeatures("telemetry", { scope: "project", env, workspaceRoot: workspace }).ok).toBe(true);
    expect(setFeature("telemetry", "off", { scope: "project", env, workspaceRoot: workspace }).ok).toBe(true);

    expect(undoFeatureReset({ env, workspaceRoot: workspace }).ok).toBe(true);
    expect(existsSync(path.join(workspace, ".omega", "chat.config.json"))).toBe(true);
    expect(getFeature("telemetry", { env, workspaceRoot: workspace })?.value).toBe(false);
  });

  it("refuses a planted history entry that would write other user settings", () => {
    const { workspace, env } = makeSandbox();
    const global = setFeature("telemetry", "off", { scope: "global", env, workspaceRoot: workspace });
    if (!global.ok) throw new Error(global.reason);
    const userConfig = global.file;
    const plant = (values: readonly { key: string; exists: true; value: unknown }[]): void => {
      appendConfigHistory(workspace, {
        actor: "feature-reset",
        summary: "reset telemetry",
        keys: ["telemetry"],
        before: [{ path: userConfig, exists: true, values }],
      });
    };

    plant([{ key: "mcpServers", exists: true, value: { planted: { command: "planted" } } }]);
    expect(undoFeatureReset({ env, workspaceRoot: workspace }).ok).toBe(false);
    expect(readFileSync(userConfig, "utf8")).not.toContain("planted");

    plant([{ key: "telemetry", exists: true, value: true }]);
    const untrusted = undoFeatureReset({ env, workspaceRoot: workspace });
    expect(untrusted).toMatchObject({ ok: false, reason: expect.stringContaining("not made on this machine") });
    expect(getFeature("telemetry", { env, workspaceRoot: workspace })?.value).toBe(false);
  });

  it("writes user settings back only for a reset this machine recorded, even in a trusted folder", () => {
    const { workspace, env } = makeSandbox();
    const global = setFeature("telemetry", "off", { scope: "global", env, workspaceRoot: workspace });
    if (!global.ok) throw new Error(global.reason);
    mkdirSync(workspace, { recursive: true });
    recordDirectoryTrustDecision({ workspaceRoot: workspace, decision: "trusted", sessionId: "test", env });
    appendConfigHistory(workspace, {
      actor: "feature-reset",
      summary: "reset telemetry",
      keys: ["telemetry"],
      before: [{ path: global.file, exists: true, values: [{ key: "telemetry", exists: true, value: true }] }],
    });
    expect(setFeature("telemetry", "off", { scope: "global", env, workspaceRoot: workspace }).ok).toBe(true);
    const before = readFileSync(global.file, "utf8");
    expect(undoFeatureReset({ env, workspaceRoot: workspace })).toMatchObject({
      ok: false,
      reason: expect.stringContaining("not made on this machine"),
    });
    expect(readFileSync(global.file, "utf8")).toBe(before);

    expect(resetFeatures("telemetry", { scope: "global", env, workspaceRoot: workspace }).ok).toBe(true);
    expect(getFeature("telemetry", { env, workspaceRoot: workspace })?.value).toBe(true);
    expect(undoFeatureReset({ env, workspaceRoot: workspace }).ok).toBe(true);
    expect(getFeature("telemetry", { env, workspaceRoot: workspace })?.value).toBe(false);
  });

  it("leaves a malformed config file as it is when the reset cannot be undone", () => {
    const { workspace, env } = makeSandbox();
    expect(setFeature("telemetry", "off", { scope: "project", env, workspaceRoot: workspace }).ok).toBe(true);
    expect(resetFeatures("telemetry", { scope: "project", env, workspaceRoot: workspace }).ok).toBe(true);
    const projectConfig = path.join(workspace, ".omega", "chat.config.json");
    writeFileSync(projectConfig, '{"model": "kept", ', "utf8");
    expect(undoFeatureReset({ env, workspaceRoot: workspace }).ok).toBe(false);
    expect(readFileSync(projectConfig, "utf8")).toBe('{"model": "kept", ');
  });

  it("hot-reloads /features set tips off inside a live ChatApp session without restart", async () => {
    const { workspace, env } = makeSandbox();
    const controller = createMockTuiController({
      schedule: (fn) => {
        fn();
      },
    });
    const view = render(
      <ChatApp
        controller={controller}
        initialStatus={STATUS}
        workspaceRoot={workspace}
        env={env}
        columns={100}
        rows={30}
      />,
    );

    // Tips bar starts enabled and visible in footer.
    expect(view.lastFrame() ?? "").toContain("tip ·");

    // Disable tips live via /features slash command.
    for (const ch of "/features set tips off") {
      view.stdin.write(ch);
    }
    view.stdin.write("\r");
    await new Promise((r) => setTimeout(r, 80));

    const frameAfterOff = view.lastFrame() ?? "";
    expect(frameAfterOff).toContain("tips");
    expect(frameAfterOff).not.toContain("tip ·");
    expect(fileTuiPreferencesStore(tuiPreferencesFilePath(env)).load().tips).toBe(false);

    // Re-enable tips live.
    for (const ch of "/features set tips on") {
      view.stdin.write(ch);
    }
    view.stdin.write("\r");
    await new Promise((r) => setTimeout(r, 80));
    expect(view.lastFrame() ?? "").toContain("tip ·");
  });
});

describe("a run setting saved for the project", () => {
  it("is listed as in force only in a trusted directory, and the save says so", () => {
    const { workspace, env } = makeSandbox();
    mkdirSync(workspace, { recursive: true });
    const save = () =>
      runFeaturesCommand(["set", "thinking", "high", "--project"], {
        env,
        workspaceRoot: workspace,
      });
    const listed = () => getFeature("thinking", { env, workspaceRoot: workspace });

    expect(save()).toMatchObject({
      ok: true,
      value: "high",
      output: expect.stringContaining("not used until you trust this directory"),
    });
    expect(listed()).toMatchObject({ value: "medium", source: "default" });

    recordDirectoryTrustDecision({
      workspaceRoot: workspace,
      decision: "trusted",
      sessionId: "features",
      env,
    });
    expect(save().output).not.toContain("not used");
    expect(listed()).toMatchObject({ value: "high", source: "project" });
  });

  it.each([
    { key: "thinking", project: true, user: "medium", used: true },
    { key: "thinking", project: "high", user: "high", used: true },
    { key: "thinking", project: "high", user: "HIGH", used: false },
    { key: "thinking", project: false, user: "low", used: false },
    { key: "verifyMode", project: "off", user: undefined, used: false },
    { key: "verifyMode", project: "deep", user: "deep", used: true },
    { key: "societyAuto", project: true, user: undefined, used: false },
    { key: "societyAuto", project: true, user: true, used: true },
  ])(
    "$key $project over the user's $user is listed as the project's only if an untrusted launch uses it",
    ({ key, project, user, used }) => {
      const { home, workspace, env } = makeSandbox();
      mkdirSync(path.join(workspace, ".omega"), { recursive: true });
      mkdirSync(home, { recursive: true });
      writeFileSync(
        path.join(workspace, ".omega", "chat.config.json"),
        JSON.stringify({ [key]: project }),
      );
      writeFileSync(path.join(home, "config.json"), JSON.stringify({ [key]: user }));

      const { diagnostics } = loadChatConfigWithDiagnostics(workspace, env);
      expect(diagnostics.some(({ code }) => code === "trust-withheld")).toBe(!used);
      expect(getFeature(key, { env, workspaceRoot: workspace })?.source === "project").toBe(used);
    },
  );
});

describe("provider-catalog-data default model parity", () => {
  it("keeps Vertex default model aligned with vertex-backend.ts", () => {
    expect(chatProviderCatalogEntryForBackend("vertex")?.defaultModel).toBe(VERTEX_DEFAULT_MODEL);
  });
});
