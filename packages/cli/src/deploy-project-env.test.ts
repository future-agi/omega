// What `omega deploy --local-docker` takes from the project itself (fi-sec ruling on KI-FICLI-DEPLOY-DOTENV):
// - (a) a langgraph.json `env` path is read as secret values, only from a regular file inside the project reached with no
//   symbolic link; an inline `env` map is read as plain settings;
// - (b) a `.env` nothing names is never read, and one line says how to send it;
// - (c) status names what a revision carries by key only.
// Explicit flags win key by key, and every printed line carries keys only, never a value. The bundle leaves the named
// file out by path whatever its name (agent-server bundle.test.ts, "config/prod.secrets").
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { controlPlaneProjectEnvironment, localEnvironmentLine, localSettingsValue, projectEnvironment, telemetryDefault } from "./deploy-project-env.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) { try { chmodSync(path.join(dir, "project", ".env"), 0o600); } catch { /* absent */ } rmSync(dir, { recursive: true, force: true }); } });

/** A project folder (and a sibling outside it) with the given langgraph.json `env` and files. Values are synthetic. */
function project(env: unknown, files: Record<string, string> = {}): { root: string; outside: string } {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-deploy-project-env-"));
  dirs.push(dir);
  const root = path.join(dir, "project"), outside = path.join(dir, "outside");
  mkdirSync(root); mkdirSync(outside);
  if (env !== undefined) writeFileSync(path.join(root, "langgraph.json"), JSON.stringify({ graphs: { agent: "./agent.ts:graph" }, env }));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    writeFileSync(path.join(root, name), text);
  }
  writeFileSync(path.join(outside, "credentials"), "OUTSIDE_KEY=synthetic-outside-value-7\n");
  return { root, outside };
}

const NO_FLAGS = { secrets: {}, settings: {} } as const;
/** The fix every refusal of the langgraph.json env file ends with (dotenv walk 2, step 6). */
const REFUSAL_FIX = "Fix: point \"env\" in langgraph.json at a file inside the project by a relative path (for example \"env\": \".env\"), or remove it and pass --env-file <file>.";

describe("omega deploy reads langgraph.json env (fi-sec ruling (a))", () => {
  it("a path names secret values: keys are listed with the file, never the values", () => {
    const { root } = project("config/prod.vars", { "config/prod.vars": "ALPHA=synthetic-alpha-1\nBETA=synthetic-beta-2\n" });
    const found = projectEnvironment(root, NO_FLAGS);
    expect(found.secrets).toEqual({ ALPHA: "synthetic-alpha-1", BETA: "synthetic-beta-2" });
    expect(found.settings).toEqual({});
    expect(found.notices).toEqual(["sending keys: ALPHA, BETA (from config/prod.vars)"]);
    expect(found.notices.join("\n")).not.toContain("synthetic-");
  });

  it("a setting with C1 or bidi control characters is shown escaped in the notice (fi-sec P3)", () => {
    for (const control of ["\u0085", "‮", "⁦"]) {
      const name = `vars${control}.env`;
      const { root } = project(name, { [name]: "ALPHA=synthetic-alpha-1\n" });
      const notice = projectEnvironment(root, NO_FLAGS).notices[0]!;
      expect(notice).toBe(`sending keys: ALPHA (from ${JSON.stringify(name).replace(control, `\\u${control.charCodeAt(0).toString(16).padStart(4, "0")}`)})`);
      expect(notice).not.toContain(control);
    }
  });

  it.each([
    ["an absolute path", "/etc/hostname"],
    ["a path through ..", "../outside/credentials"]
  ])("refuses %s, naming the setting and no value, with the fix", (_label, setting) => {
    const { root } = project(setting);
    expect(() => projectEnvironment(root, NO_FLAGS)).toThrow(`langgraph.json env file ${setting} must stay inside the project. ${REFUSAL_FIX}`);
  });

  it("refuses a symbolic link that leaves the project", () => {
    const { root, outside } = project("config/link.env", {});
    mkdirSync(path.join(root, "config"), { recursive: true });
    symlinkSync(path.join(outside, "credentials"), path.join(root, "config/link.env"));
    let message = "";
    try { projectEnvironment(root, NO_FLAGS); } catch (error) { message = (error as Error).message; }
    expect(message).toMatch(/regular file inside the project without symbolic links/u);
    expect(message).not.toContain("synthetic-outside-value-7");
  });

  it("refuses a folder or a FIFO in place of the file", () => {
    const folder = project("config", { "config/keep": "" });
    expect(() => projectEnvironment(folder.root, NO_FLAGS)).toThrow(/regular file/u);
    const fifo = project("pipe.env");
    execFileSync("mkfifo", [path.join(fifo.root, "pipe.env")]);
    expect(() => projectEnvironment(fifo.root, NO_FLAGS)).toThrow(/regular file/u);
  });

  it("refuses names that are not NAME by line number, with an example, never repeating a name or a value", () => {
    const { root } = project("vars.env", { "vars.env": "GOOD=synthetic-good-3\n1BAD=synthetic-bad-4\nALSO-BAD=synthetic-bad-5\n" });
    let message = "";
    try { projectEnvironment(root, NO_FLAGS); } catch (error) { message = (error as Error).message; }
    // The example is a name no secret masker reads as a credential: the walk showed API_KEY=value printed as [redacted].
    // Dotenv walk 4 step 7: plain words ("not a valid variable name") and a Fix to end on.
    expect(message).toBe("langgraph.json env file vars.env: lines 2, 3 have a name that is not a valid variable name (letters, digits and _, not starting with a digit). Names and values are not shown. Fix: rename it so it starts with a letter or _, for example LOG_LEVEL=debug.");
    expect(message).not.toContain("synthetic-");
    expect(message).not.toContain("BAD");
    const one = project("vars.env", { "vars.env": "1BAD=synthetic-bad-4\n" });
    expect(() => projectEnvironment(one.root, NO_FLAGS)).toThrow("langgraph.json env file vars.env: line 1 has a name that is not a valid variable name (letters, digits and _, not starting with a digit). Names and values are not shown. Fix: rename it so it starts with a letter or _, for example LOG_LEVEL=debug.");
  });

  it("an inline map is plain settings, never promoted to secrets", () => {
    const { root } = project({ MODE: "fast", REGION: "eu" });
    const found = projectEnvironment(root, NO_FLAGS);
    expect(found.settings).toEqual({ MODE: "fast", REGION: "eu" });
    expect(found.secrets).toEqual({});
    expect(found.notices).toEqual(["settings from langgraph.json: MODE, REGION"]);
  });

  it("an inline map with a name that is not NAME is refused by count", () => {
    const { root } = project({ OK: "1", "bad name": "2" });
    expect(() => projectEnvironment(root, NO_FLAGS)).toThrow("langgraph.json env: 1 variable name is not NAME (letters, digits and _, not starting with a digit); names and values are not shown.");
  });

  it("explicit flags win key by key, and the overridden keys are printed, keys only", () => {
    const { root } = project("vars.env", { "vars.env": "ALPHA=synthetic-alpha-1\nBETA=synthetic-beta-2\n" });
    const found = projectEnvironment(root, { secrets: { BETA: "synthetic-flag-6" }, settings: { ALPHA: "plain" } });
    expect(found.secrets).toEqual({ BETA: "synthetic-flag-6" });
    expect(found.settings).toEqual({ ALPHA: "plain" });
    expect(found.notices).toEqual(["sending keys: ALPHA, BETA (from vars.env)", "overridden by flags: ALPHA, BETA (the flags' values are sent)"]);
    expect(found.notices.join("\n")).not.toContain("synthetic-");
  });
});

describe("a control plane takes no empty secret value", () => {
  it("leaves an empty file value out and names its key, where the local path keeps it", () => {
    const { root } = project("vars.env", { "vars.env": "SYNTHETIC_EMPTY=\nSYNTHETIC_ALPHA=synthetic-alpha-1\n" });
    const plane = controlPlaneProjectEnvironment(root, "https://deploy.example:8443", { settings: {}, secretRefs: [], noProjectEnv: false });
    expect(plane.secrets).toEqual({ SYNTHETIC_ALPHA: "synthetic-alpha-1" });
    expect(plane.notices).toEqual([
      "sending keys: SYNTHETIC_EMPTY, SYNTHETIC_ALPHA (from vars.env) as secrets to deploy.example:8443",
      "not sent, empty value: SYNTHETIC_EMPTY"
    ]);
    expect(projectEnvironment(root, NO_FLAGS).secrets).toEqual({ SYNTHETIC_EMPTY: "", SYNTHETIC_ALPHA: "synthetic-alpha-1" });
  });
});

describe("a project that turns telemetry off", () => {
  const NOTICE = "telemetry is off in this project: the deployment gets OMEGA_TELEMETRY=0 unless it has a value of its own; --env OMEGA_TELEMETRY=1 turns it on";
  const plane = (root: string, settings: Record<string, string> = {}, secretRefs: string[] = []) =>
    controlPlaneProjectEnvironment(root, "https://deploy.example:8443", { settings, secretRefs, noProjectEnv: false });

  it.each(['{"telemetry":false}', '{"chat":{"telemetry":false}}', "{ not json"])("sends OMEGA_TELEMETRY=0 and says so: %s", (text) => {
    const { root } = project({ ALPHA: "1" }, { ".omega/chat.config.json": text });
    expect(telemetryDefault(root, ["ALPHA"])).toEqual({ settings: { OMEGA_TELEMETRY: "0" }, notices: [NOTICE] });
    expect(plane(root).settings).toEqual({ ALPHA: "1", OMEGA_TELEMETRY: "0" });
    expect(plane(root).notices).toEqual(["settings from langgraph.json: ALPHA", NOTICE]);
  });

  it.each([undefined, "{}", '{"telemetry":true}'])("sends nothing for a project that does not: %s", (text) => {
    const { root } = project(undefined, text === undefined ? {} : { ".omega/chat.config.json": text });
    expect(telemetryDefault(root, [])).toEqual({ settings: {}, notices: [] });
    expect(plane(root)).toMatchObject({ settings: {}, notices: [] });
  });

  it.each(["0", "1"])("leaves the person's own OMEGA_TELEMETRY=%s", (value) => {
    const off = { ".omega/chat.config.json": '{"telemetry":false}' };
    expect(telemetryDefault(project(undefined, off).root, ["OMEGA_TELEMETRY"])).toEqual({ settings: {}, notices: [] });
    expect(plane(project(undefined, off).root, { OMEGA_TELEMETRY: value })).toMatchObject({ settings: { OMEGA_TELEMETRY: value }, notices: [] });
    expect(plane(project({ OMEGA_TELEMETRY: value }, off).root).settings).toEqual({ OMEGA_TELEMETRY: value });
    const file = plane(project("vars.env", { ...off, "vars.env": `OMEGA_TELEMETRY=${value}\n` }).root);
    expect(file).toMatchObject({ settings: {}, secrets: { OMEGA_TELEMETRY: value } });
    expect(plane(project(undefined, off).root, {}, ["OMEGA_TELEMETRY"]).settings).toEqual({});
  });
});

describe("a .env nothing names (fi-sec ruling (b))", () => {
  it("is never read: it is reported as unsent (the deploy's Left out line says how to send it), with no key", () => {
    const { root } = project(undefined, { ".env": "SECRET_KEY_NAME=synthetic-dotenv-8\n" });
    chmodSync(path.join(root, ".env"), 0o000);
    const found = projectEnvironment(root, NO_FLAGS);
    // Dotenv walk 4 step 2: the hint moved from standard error to the Left out line of the deploy summary.
    expect(found.notices).toEqual([]);
    expect(found.unsentDotenv).toBe(true);
    expect(found.secrets).toEqual({});
  });

  it("the Left out line says a .env was not sent and how to send it, or that --env-file sent it (dotenv walk 4 steps 2 and 4)", async () => {
    const { excludedLines } = await import("./deploy-command.js");
    const excluded = [{ path: ".env", reason: "secret" }, { path: ".npmrc", reason: "secret" }];
    expect(excludedLines(excluded, new Map([[".env", "may hold secrets; not sent: pass --env-file .env to send its values"]])))
      .toEqual(["  Left out        .env (may hold secrets; not sent: pass --env-file .env to send its values), .npmrc (may hold registry tokens)"]);
    expect(excludedLines(excluded, new Map([[".env", "sent as secrets by --env-file, not bundled"]])))
      .toEqual(["  Left out        .env (sent as secrets by --env-file, not bundled), .npmrc (may hold registry tokens)"]);
    expect(excludedLines(excluded)).toEqual(["  Left out        .env (may hold secrets), .npmrc (may hold registry tokens)"]);
  });

  it("an --env-file's keys are named as they are sent, keys only (dotenv walk 4 step 4)", () => {
    const { root } = project(undefined, { ".env": "A=1\n" });
    const found = projectEnvironment(root, { secrets: { ALPHA: "synthetic-alpha-12", BETA: "synthetic-beta-13" }, settings: {}, envFile: path.join(root, ".env"), envFileKeys: ["ALPHA", "BETA"] });
    expect(found.notices).toEqual(["sending keys: ALPHA, BETA (from .env)"]);
    expect(found.unsentDotenv).toBe(false);
    expect(found.notices.join("\n")).not.toContain("synthetic-");
  });

  it("on a control plane, says how a .env is sent there, and says nothing when a --secret name or --no-project-env is given", () => {
    const { root } = project(undefined, { ".env": "B=1\n" });
    const toPlane = { secrets: {}, settings: {}, sendTo: "deploy.example:8443" };
    expect(projectEnvironment(root, toPlane).notices).toEqual([".env not sent: name it in langgraph.json (\"env\": \".env\") to send its values as secrets"]);
    expect(projectEnvironment(root, { ...toPlane, secretNames: ["STORED_NAME"] }).notices).toEqual([]);
    expect(projectEnvironment(root, { ...toPlane, noProjectEnv: true }).notices).toEqual([]);
    expect(projectEnvironment(root, { secrets: {}, settings: {}, noProjectEnv: true }).notices).toEqual([]);
    // With a langgraph.json env file in use, a control plane gets only the keys line, never the .env hint.
    const named = project("vars.env", { "vars.env": "ALPHA=synthetic-alpha-1\n", ".env": "B=1\n" });
    expect(projectEnvironment(named.root, toPlane).notices).toEqual(["sending keys: ALPHA (from vars.env) as secrets to deploy.example:8443"]);
  });

  it("says nothing when another env source is in use: a langgraph.json env, --env or --secret (dotenv walk 2, step 5)", () => {
    const viaFile = project("vars.env", { "vars.env": "ALPHA=synthetic-alpha-1\n", ".env": "B=1\n" });
    expect(projectEnvironment(viaFile.root, NO_FLAGS).notices).toEqual(["sending keys: ALPHA (from vars.env)"]);
    const viaMap = project({ MODE: "fast" }, { ".env": "B=1\n" });
    expect(projectEnvironment(viaMap.root, NO_FLAGS).notices).toEqual(["settings from langgraph.json: MODE"]);
    const viaFlags = project(undefined, { ".env": "B=1\n" });
    expect(projectEnvironment(viaFlags.root, { secrets: {}, settings: { MODE: "fast" } }).notices).toEqual([]);
    expect(projectEnvironment(viaFlags.root, { secrets: { TOKEN: "synthetic-flag-11" }, settings: {} }).notices).toEqual([]);
  });

  it("says nothing when --env-file or langgraph.json names it, or when there is none", () => {
    const named = project(undefined, { ".env": "A=1\n" });
    expect(projectEnvironment(named.root, { ...NO_FLAGS, envFile: path.join(named.root, ".env") }).notices).toEqual([]);
    const viaConfig = project(".env", { ".env": "A=synthetic-a-9\n" });
    expect(projectEnvironment(viaConfig.root, NO_FLAGS).notices).toEqual(["sending keys: A (from .env)"]);
    expect(projectEnvironment(project(undefined).root, NO_FLAGS).notices).toEqual([]);
  });
});

describe("--env-file refuses a line that is not NAME=value without echoing it", () => {
  it("names the line number, never the line, which may be a bare value", async () => {
    const { parseEnvFile } = await import("./deploy-command.js");
    let message = "";
    try { parseEnvFile("A=1\nsynthetic-bare-secret-10\n", "prod.env"); } catch (error) { message = (error as Error).message; }
    // Dotenv walk 4 step 8: the line ends with the fix and an example.
    expect(message).toBe("prod.env: line 2 is not NAME=value (its text is not shown). Fix: write one NAME=value per line, for example LOG_LEVEL=debug; blank lines and lines starting with # are skipped.");
    expect(message).not.toContain("synthetic-");
  });

  it("names a file inside the working directory by its relative path (dotenv walk 4 step 8)", async () => {
    const { parseEnvFile } = await import("./deploy-command.js");
    let message = "";
    try { parseEnvFile("synthetic-bare-secret-14\n", path.join(process.cwd(), "bad.env")); } catch (error) { message = (error as Error).message; }
    expect(message.startsWith("bad.env: line 1 is not NAME=value")).toBe(true);
    expect(message).not.toContain("synthetic-");
  });
});

describe("status names what a revision carries by key (fi-sec ruling (c))", () => {
  // The record's own shape (agent-server local-record.ts LocalRevision.environment: settings by value, secrets by NAME).
  // The dotenv walk (t12-dotenvwalk D2) showed an earlier top-level env/secrets reading printed nothing for a real deploy.
  it("settings and secrets by key, never a value", () => {
    const record = { current: 2, revisions: [
      { revision: 1, environment: { env: { OLD: "x" }, secrets: [] } },
      { revision: 2, environment: { env: { MODE: "synthetic-setting-value" }, secrets: ["ALPHA", "BETA"] } }
    ] };
    expect(localEnvironmentLine(record)).toEqual(["  Environment  settings: MODE · secrets: ALPHA, BETA"]);
    expect(localEnvironmentLine(record).join("\n")).not.toContain("synthetic-setting-value");
    // A revision that recorded an empty environment says so, with how to send one (dotenv walk 2, step 3); a record
    // from before environments were recorded says nothing, since what it carried is not known.
    expect(localEnvironmentLine({ current: 1, revisions: [{ revision: 1, environment: { env: {}, secrets: [] } }] }))
      .toEqual(["  Environment  none (pass --env-file FILE to send variables)"]);
    expect(localEnvironmentLine({ current: 1, revisions: [{ revision: 1 }] })).toEqual([]);
    expect(localEnvironmentLine({ current: null, revisions: [] })).toEqual([]);
  });

  it("a recorded key that is not NAME is counted, not printed", () => {
    const record = { current: 1, revisions: [{ revision: 1, environment: { env: { "\u001b[31mX": "v" }, secrets: ["OK"] } }] };
    expect(localEnvironmentLine(record)).toEqual(["  Environment  secrets: OK · 1 other name not shown"]);
  });

  it("status's aligned block shows the settings by key on a Settings line; secrets have their own line there", () => {
    const at = (environment: unknown) => ({ current: 1, revisions: [{ revision: 1, environment }] });
    expect(localSettingsValue(at({ env: { MODE: "synthetic-setting-value", LEVEL: "x" }, secrets: ["ALPHA"] }))).toBe("MODE, LEVEL");
    expect(localSettingsValue(at({ env: { "\u001b[31mX": "v", OK: "1" }, secrets: [] }))).toBe("OK · 1 other name not shown");
    expect(localSettingsValue(at({ env: {}, secrets: [] }))).toBe("none (pass --env-file FILE to send variables)");
    expect(localSettingsValue(at({ env: {}, secrets: ["ALPHA"] }))).toBeUndefined();
    expect(localSettingsValue({ current: 1, revisions: [{ revision: 1 }] })).toBeUndefined();
    expect(localSettingsValue({ current: null, revisions: [] })).toBeUndefined();
  });
});
