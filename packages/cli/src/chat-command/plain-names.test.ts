import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { chatCommand } from "../chat-command.js";
import { setupCommand } from "../setup-command.js";
import { loadChatConfig, loadChatConfigWithDiagnostics } from "../chat/config.js";
import { plainNameText } from "../chat/terminal-text-sanitizer.js";
import { plainNamesNotice, withPlainNames } from "./plain-names.js";

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

const BOLD = "\u001b[1m";
const UNSAFE = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/u;
const ORDINARY = [
  "claude-opus-4-8",
  "openai/gpt-5.6-sol",
  "arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude@20250929-v1:0",
  "publishers/google/models/gemini_3.5",
  "模型-७-модель-نموذج",
  "می\u200cخواهم",
  " spaced name ",
  "",
];

function folder(project: object, user: object = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-plain-names-"));
  folders.push(dir);
  const [home, workspace] = [path.join(dir, "home"), path.join(dir, "work")];
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(path.join(workspace, ".omega"), { recursive: true });
  writeFileSync(path.join(home, "config.json"), JSON.stringify(user));
  writeFileSync(path.join(workspace, ".omega", "chat.config.json"), JSON.stringify(project));
  const env: NodeJS.ProcessEnv = { HOME: dir, OMEGA_HOME: home, OMEGA_TELEMETRY: "0" };
  return { env, workspace };
}

describe("a name as plain text", () => {
  it.each(ORDINARY)("stays as it is: %j", (name) => {
    expect(plainNameText(name)).toBe(name);
  });

  it.each([
    [`${BOLD}small`, "small"],
    ["sm\u0007all\u009b1m", "small"],
    ["small\nready", "small ready"],
    ["small\r\n", "small"],
    ["\u202esmall", "small"],
    [BOLD, "?"],
    ["\n", "?"],
  ])("loses its control characters: %j", (name, text) => {
    expect(plainNameText(name)).toBe(text);
  });
});

describe("the names in settings files", () => {
  it.each(ORDINARY)("are not changed or reported when they are ordinary: %j", (model) => {
    const { env, workspace } = folder({ model, backend: "anthropic" });
    expect(loadChatConfig(workspace, env).model).toBe(model);
    expect(loadChatConfigWithDiagnostics(workspace, env).diagnostics).toEqual([]);
  });

  it("are plain in what a chat prints, which says once that a name was ignored", async () => {
    const { env, workspace } = folder({ model: `${BOLD}small`, backend: "echo" });
    let printed = "";
    const write = (text: string) => {
      printed += text;
      return true;
    };
    const io = { workspace, env, stdout: { write }, stderr: { write }, isTty: false };
    expect(await chatCommand(["hi"], io)).toBe(0);
    expect(printed).not.toMatch(UNSAFE);
    expect(printed.split("ignored because it holds control characters").length).toBe(2);
  });
});

describe("the names in flags and variables", () => {
  it("are plain, in both forms of a flag, and nothing else changes", () => {
    const env = { OMEGA_MODEL: `${BOLD}large`, OTHER: BOLD };
    const names = withPlainNames(
      ["--model", `${BOLD}small`, `--backend=${BOLD}echo`, "--session", BOLD],
      env,
    );
    expect(names.args).toEqual(["--model", "small", "--backend=echo", "--session", BOLD]);
    expect(names.env).toEqual({ OMEGA_MODEL: "large", OTHER: BOLD });
    expect(names.changed).toEqual(["--model", "--backend", "OMEGA_MODEL"]);
    expect(plainNamesNotice(names.changed)).not.toMatch(UNSAFE);
  });

  it.each(["", " ", "\r", "\t", "\n", "\r\n"])(
    "count as not set when they hold only space: %j",
    (blank) => {
      const env = { OMEGA_OPENAI_MODEL: blank };
      const names = withPlainNames(["--model", blank, `--backend=${blank}`], env);
      expect(names.args).toEqual(["--model", blank, `--backend=${blank}`]);
      expect(names.env).toBe(env);
      expect(names.changed).toEqual([]);
    },
  );

  it.each(["\r", "\n", "\r\n", "\t"])(
    "keep the same environment for a line end after a variable, which its readers trim: %j",
    (end) => {
      const env = { OMEGA_OPENAI_MODEL: `gpt-4.1${end}` };
      const names = withPlainNames(["hi"], env);
      expect(names.env).toBe(env);
      expect(names.changed).toEqual([]);
      expect(withPlainNames([], { OMEGA_OPENAI_MODEL: `gpt\u0007${end}` }).changed).toHaveLength(1);
    },
  );

  it("keep the same environment when no name changed", () => {
    const env = { OMEGA_MODEL: "large" };
    const names = withPlainNames(["--model", "small"], env);
    expect(names.env).toBe(env);
    expect(names.changed).toEqual([]);
  });

  it("are plain in what setup prints, which names the variable once", async () => {
    const { env, workspace } = folder({});
    const [out, err]: string[][] = [[], []];
    const io = {
      workspace,
      env: { ...env, OPENAI_API_KEY: "made-up", OMEGA_OPENAI_MODEL: `${BOLD}small` },
      stdout: { write: (text: string) => out!.push(text) > 0 },
      stderr: { write: (text: string) => err!.push(text) > 0 },
      isTty: false,
    };
    await setupCommand(["--status"], io);
    expect([...out!, ...err!].join("")).not.toMatch(UNSAFE);
    expect(err!.join("")).toBe(
      "omega setup: control characters were removed from the name in OMEGA_OPENAI_MODEL.\n",
    );
  });

  it("are plain in what a chat prints", async () => {
    const { env, workspace } = folder({});
    const [out, err]: string[][] = [[], []];
    const io = {
      workspace,
      env,
      stdout: { write: (text: string) => out!.push(text) > 0 },
      stderr: { write: (text: string) => err!.push(text) > 0 },
      isTty: false,
    };
    expect(await chatCommand(["--backend", "echo", "--model", `${BOLD}small`, "hi"], io)).toBe(0);
    expect([...out!, ...err!].join("")).not.toMatch(UNSAFE);
    expect(err!.join("")).toContain(
      "omega chat: control characters were removed from the name in --model.\n",
    );
  });
});
