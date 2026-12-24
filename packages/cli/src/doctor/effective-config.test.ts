import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadChatConfig, loadChatConfigWithDiagnostics, resolveChatProfileEnvironment } from "../chat/config.js";
import { VENDOR_PROFILES } from "../connect/backend.js";
import { collectDoctorChecks, formatDoctorCheckRows, runDoctorCommand } from "./doctor-command.js";
import type { DoctorReport } from "./doctor-command.js";
import { CONFINING_HOST } from "./host-sandbox.test-helper.js";

describe("DX-04: doctor measures the effective user-then-project chat config", () => {
  let workspace: string;
  let home: string;
  let userPath: string;
  let projectPath: string;
  let env: NodeJS.ProcessEnv;

  beforeEach(() => {
    workspace = mkdtempSync(path.join(tmpdir(), "omega-doctor-effective-ws-"));
    home = mkdtempSync(path.join(tmpdir(), "omega-doctor-effective-home-"));
    userPath = path.join(home, "config.json");
    projectPath = path.join(workspace, ".omega", "chat.config.json");
    // A synthetic connection, with no provider calls or ambient credentials.
    env = { OMEGA_HOME: home, PATH: "", OPENAI_API_KEY: "doctor-fixture-only" };
  });
  afterEach(() => {
    rmSync(workspace, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  function writeConfig(file: string, doc: unknown): void {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`);
  }

  function backendCheck() {
    return collectDoctorChecks(env, workspace).results.find((row) => row.id === "chat-backend")!;
  }

  async function command(args: string[]): Promise<{ code: number; text: string }> {
    let text = "";
    const code = await runDoctorCommand(args, {
      ...CONFINING_HOST, env, workspace, stdout: { write(value: string) { text += value; return true; } }
    });
    return { code, text };
  }

  it.each([
    { backend: "echo", model: "echo" },
    { backend: "openai", chat: { backend: "echo", model: "echo" } }
  ])("catches a user-level echo pin with a connected vendor and no project config (%j)", (user) => {
    writeConfig(userPath, user);
    expect(existsSync(projectPath)).toBe(false);
    expect(loadChatConfig(workspace, env).backend).toBe("echo");
    const rows = collectDoctorChecks(env, workspace).results;
    expect(rows.find((row) => row.id === "credentials")?.status).toBe("ok");
    const echo = rows.find((row) => row.id === "chat-backend")!;
    expect(echo.status).toBe("warn");
    expect(echo.fix).toMatchObject({ kind: "set-chat-backend", vendor: "openai" });
    expect(echo).toMatchObject({ configSources: { backend: userPath, model: userPath } });
    expect(echo.measured).not.toContain("no project");
    expect(formatDoctorCheckRows(rows).join("\n")).toContain(`backend from ${userPath}`);
    expect(formatDoctorCheckRows(rows).join("\n")).toContain(`model from ${userPath}`);
    expect(existsSync(path.dirname(projectPath))).toBe(false);
  });

  interface MergeCase {
    name: string;
    user: unknown;
    project: unknown;
    backend: string;
    model: string;
    backendSource: "user" | "project";
    modelSource: "user" | "project";
    status: "ok" | "warn";
  }
  const cases: MergeCase[] = [
    { name: "project overrides both user echo settings", user: { backend: "echo", model: "echo" }, project: { backend: "openai", model: "project-model" }, backend: "openai", model: "project-model", backendSource: "project", modelSource: "project", status: "ok" },
    { name: "project backend equal to the user's keeps the user's model", user: { backend: "openai", model: "user-model" }, project: { backend: "openai" }, backend: "openai", model: "user-model", backendSource: "project", modelSource: "user", status: "ok" },
    { name: "project model keeps inherited echo backend", user: { backend: "echo", model: "echo" }, project: { model: "project-model" }, backend: "echo", model: "project-model", backendSource: "user", modelSource: "project", status: "warn" },
    { name: "nested project echo overrides user vendor", user: { chat: { backend: "openai", model: "user-model" } }, project: { backend: "openai", chat: { backend: "echo", model: "echo" } }, backend: "echo", model: "echo", backendSource: "project", modelSource: "project", status: "warn" },
    { name: "nested project section ignores flat pins", user: { chat: { backend: "openai", model: "user-model" } }, project: { backend: "echo", model: "echo", chat: { plain: true } }, backend: "openai", model: "user-model", backendSource: "user", modelSource: "user", status: "ok" },
    { name: "invalid project values do not mask user pins", user: { backend: "echo", model: "echo" }, project: { backend: null, model: 42 }, backend: "echo", model: "echo", backendSource: "user", modelSource: "user", status: "warn" },
    { name: "equal project values still belong to the project", user: { backend: "openai", model: "same-model" }, project: { backend: "openai", model: "same-model" }, backend: "openai", model: "same-model", backendSource: "project", modelSource: "project", status: "ok" },
    { name: "empty strings override rather than falling back", user: { backend: "echo", model: "echo" }, project: { backend: "", model: "" }, backend: "", model: "", backendSource: "project", modelSource: "project", status: "ok" }
  ];
  it.each(cases)("matches the loader and attributes each setting: $name", (fixture) => {
    writeConfig(userPath, fixture.user);
    writeConfig(projectPath, fixture.project);
    const loaded = loadChatConfig(workspace, env);
    expect(loaded).toMatchObject({ backend: fixture.backend, model: fixture.model });
    const source = { user: userPath, project: projectPath };
    const row = backendCheck();
    expect(row.status).toBe(fixture.status);
    expect(row).toMatchObject({ configSources: { backend: source[fixture.backendSource], model: source[fixture.modelSource] } });
    if (fixture.status === "ok") {
      expect(row.measured).toContain(`backend=${loaded.backend}`);
      expect(row.measured).toContain(`model=${loaded.model}`);
      expect(row.fix).toBeUndefined();
    }
  });

  it.each([
    { user: { backend: "echo", model: "echo" }, backend: "openai" },
    { user: { chat: { backend: "openai", model: "user-model" } }, backend: "groq" }
  ])("names no file for a model the project's other backend leaves out (%j)", async ({ user, backend }) => {
    writeConfig(userPath, user);
    // First-run setup wrote this project file: it leaves the model out when that is the provider's default.
    writeConfig(projectPath, { backend, setup: { completedAt: "2026-12-01T00:00:00.000Z" } });
    const row = backendCheck();
    expect(row).toMatchObject({ status: "ok", configSources: { backend: projectPath } });
    expect(row.configSources).not.toHaveProperty("model");
    expect(row.measured).toContain(`backend=${backend} · model=(default)`);
    expect((await command([])).text).not.toContain("model from");
    const loaded = loadChatConfig(workspace, env);
    expect(loaded.backend).toBe(backend);
    expect(loaded).not.toHaveProperty("model");
  });

  it("names the user's file for a model that a hand-written project file does not name", () => {
    writeConfig(userPath, { chat: { backend: "openai", model: "user-model" } });
    writeConfig(projectPath, { backend: "groq" });
    expect(loadChatConfig(workspace, env)).toMatchObject({ backend: "groq", model: "user-model" });
    expect(backendCheck()).toMatchObject({
      status: "ok",
      configSources: { backend: projectPath, model: userPath }
    });
  });

  it.each(["{broken-json", "[]"])("reports an invalid project file separately while diagnosing the user echo pin (%s)", (raw) => {
    writeConfig(userPath, { model: "echo" });
    mkdirSync(path.dirname(projectPath));
    writeFileSync(projectPath, raw);
    expect(loadChatConfig(workspace, env).model).toBe("echo");
    const rows = collectDoctorChecks(env, workspace).results;
    expect(rows.find((row) => row.id === "chat-config")?.status).toBe("fail");
    expect(rows.find((row) => row.id === "chat-backend")).toMatchObject({ status: "warn", configSources: { model: userPath } });
    expect(readFileSync(projectPath, "utf8")).toBe(raw);
  });

  it("reads the files as the chat does: a model that is too long is not the project's, and every warning is listed", () => {
    writeConfig(userPath, { chat: { backend: "openai", model: "mine", learning: false, preactionDeny: true, tokenBudget: 1000 } });
    writeConfig(projectPath, { model: "m".repeat(3_000), learning: true, preactionDeny: false, tokenBudget: 9000 });
    const { diagnostics } = loadChatConfigWithDiagnostics(workspace, env, { migrate: false });
    expect(diagnostics.map((warning) => warning.path)).toEqual(["model", "preactionDeny", "learning", "tokenBudget"]);
    const rows = collectDoctorChecks(env, workspace).results;
    expect(rows.find((row) => row.id === "chat-backend")).toMatchObject({ configSources: { backend: userPath, model: userPath } });
    const project = rows.find((row) => row.id === "chat-config")!;
    expect(project.status).toBe("warn");
    for (const { message } of diagnostics) expect(project.measured).toContain(message);
    expect(rows.find((row) => row.id === "user-config")).toMatchObject({ status: "ok", measured: "parses" });
  });

  it.each(["chat.config.json", "config.json"])("lists a project profile the chat does not use (.omega/%s)", (name) => {
    writeConfig(path.join(workspace, ".omega", name), { profile: "x" });
    const { diagnostics } = resolveChatProfileEnvironment(workspace, env);
    expect(diagnostics).toHaveLength(1);
    expect(collectDoctorChecks(env, workspace).results.find((row) => row.id === "chat-config")).toMatchObject({
      status: "warn", measured: diagnostics[0]!.message
    });
  });

  it("diagnoses an inherited unknown backend and names its user source", () => {
    writeConfig(userPath, { backend: "not-a-vendor" });
    const row = collectDoctorChecks(env, workspace).results.find((entry) => entry.id === "backend-vendor");
    expect(row).toMatchObject({ status: "warn", configSources: { backend: userPath } });
    expect(row?.measured).toContain(`backend from ${userPath}`);
  });

  it("does not invent file sources when both configs are absent", () => {
    const row = backendCheck();
    expect(row.status).toBe("ok");
    expect(row).not.toHaveProperty("configSources");
    expect(readdirSync(home)).toEqual([]);
    expect(readdirSync(workspace)).toEqual([]);
  });

  it("JSON and text reports retain source paths without writing either scope", async () => {
    writeConfig(userPath, { chat: { backend: "echo", model: "echo", preactionDeny: true } });
    const original = readFileSync(userPath, "utf8");
    const json = await command(["--json"]);
    const report = JSON.parse(json.text) as DoctorReport;
    expect(report.checks.find((row) => row.id === "chat-backend")).toMatchObject({ status: "warn", configSources: { backend: userPath, model: userPath } });
    const text = await command([]);
    expect(text.text).toContain(`backend from ${userPath}`);
    expect(text.text).toContain(`model from ${userPath}`);
    expect(readFileSync(userPath, "utf8")).toBe(original);
    expect(readdirSync(home)).toEqual(["config.json"]);
    expect(readdirSync(workspace)).toEqual([]);
  });

  it("--fix creates a project override for inherited echo without rewriting user-wide config", async () => {
    writeConfig(userPath, { chat: { backend: "echo", model: "echo", preactionDeny: true }, other: "keep" });
    const original = readFileSync(userPath, "utf8");
    const result = await command(["--fix"]);
    expect(result.code).toBe(0);
    expect(loadChatConfig(workspace, env)).toMatchObject({ backend: "openai", model: VENDOR_PROFILES.openai.defaultModel, preactionDeny: true });
    expect(readFileSync(userPath, "utf8")).toBe(original);
    expect(readdirSync(home)).toEqual(["config.json"]);
    expect(backendCheck()).toMatchObject({ status: "ok", configSources: { backend: projectPath, model: projectPath } });
    expect(result.text).toContain(projectPath);
    expect(result.text).not.toContain("backed up");
    expect(existsSync(`${projectPath}.bak`)).toBe(false);
  });

  it("--fix saves no default model when the person's settings name none, and says so", async () => {
    writeConfig(projectPath, { backend: "echo", model: "echo" });
    const result = await command(["--fix"]);
    expect(result.code).toBe(0);
    expect(JSON.parse(readFileSync(projectPath, "utf8"))).toEqual({ backend: "openai" });
    expect(loadChatConfig(workspace, env).model).toBeUndefined(); // chat starts on the vendor's default, also a later one
    expect(result.text).toContain("→ wrote openai, no model saved (backed up to ");
    expect(backendCheck()).toMatchObject({ status: "ok", configSources: { backend: projectPath } });
    expect(backendCheck().measured).toContain("backend=openai · model=(default)");
  });

  it("--fix leaves the model a person set for the connected vendor in use", async () => {
    writeConfig(userPath, { backend: "openai", model: "person-model" });
    writeConfig(projectPath, { backend: "echo", model: "echo" });
    expect((await command(["--fix"])).code).toBe(0);
    expect(JSON.parse(readFileSync(projectPath, "utf8"))).toEqual({ backend: "openai" });
    expect(loadChatConfig(workspace, env)).toMatchObject({ backend: "openai", model: "person-model" });
  });

  it("--fix changes only the existing project section and backs up its exact prior bytes", async () => {
    writeConfig(userPath, { backend: "echo", model: "echo", preactionDeny: true });
    writeConfig(projectPath, { chat: { plain: true }, other: "keep-project" });
    const originalUser = readFileSync(userPath, "utf8");
    const originalProject = readFileSync(projectPath, "utf8");
    const result = await command(["--fix", "--json"]);
    expect(result.code).toBe(0);
    expect(JSON.parse(readFileSync(projectPath, "utf8"))).toEqual({ chat: { plain: true, backend: "openai", model: VENDOR_PROFILES.openai.defaultModel }, other: "keep-project" });
    expect(readFileSync(`${projectPath}.bak`, "utf8")).toBe(originalProject);
    expect(readFileSync(userPath, "utf8")).toBe(originalUser);
    expect(readdirSync(home)).toEqual(["config.json"]);
    const report = JSON.parse(result.text) as DoctorReport;
    expect(report.checks.find((row) => row.id === "chat-backend")).toMatchObject({ status: "ok", configSources: { backend: projectPath, model: projectPath } });
  });
});
