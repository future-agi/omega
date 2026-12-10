import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadChatConfig, projectChatConfigPath, writeChatConfigFileAtomically } from "./config.js";
import {
  collectProjectInstructions,
  formatProjectInstructionStatus,
  projectInstructionSystemText,
  type ProjectInstructionInput
} from "./project-instructions.js";

describe("project instruction hierarchy in chat", () => {
  let base: string;
  let workspaceRoot: string;
  let homeDir: string;

  beforeEach(() => {
    base = mkdtempSync(path.join(tmpdir(), "omega-instruction-chat-"));
    workspaceRoot = path.join(base, "repo");
    homeDir = path.join(base, "private-omega-home");
    mkdirSync(path.join(workspaceRoot, ".git"), { recursive: true });
    mkdirSync(homeDir);
  });
  afterEach(() => rmSync(base, { recursive: true, force: true }));

  function put(relative: string, text: string, root = workspaceRoot): void {
    const target = path.join(root, relative);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, text);
  }

  function collect(options: Partial<ProjectInstructionInput> = {}) {
    return collectProjectInstructions({ workspaceRoot, homeDir, cwd: workspaceRoot, config: {}, trustAllowsFileInstructions: true, ...options });
  }

  it("preserves the exact v0 prompt bytes with only a root AGENTS.md", () => {
    put("AGENTS.md", " \r\n# Café\r\n\r\nKeep λ literal.  \r\n");
    const status = collect();
    expect(status.protocol).toBe("omega-chat-project-instructions/v0");
    expect(projectInstructionSystemText(status)).toBe([
      "Project instructions below are loaded from Omega chat setup and local repo instruction files.",
      "Follow them when they are compatible with higher-priority system/developer instructions and safety policy.",
      "",
      "## AGENTS.md",
      "Source: AGENTS.md",
      "# Café",
      "",
      "Keep λ literal."
    ].join("\n"));
  });

  it("renders AGENTS.md, CLAUDE.md and .omega/team-policy.md together in the v0 prompt layout", () => {
    put("AGENTS.md", "AGENTS_NOTE");
    put("CLAUDE.md", "CLAUDE_NOTE");
    put(".omega/team-policy.md", "POLICY_NOTE");
    const status = collect();
    expect(projectInstructionSystemText(status)).toBe([
      "Project instructions below are loaded from Omega chat setup and local repo instruction files.",
      "Follow them when they are compatible with higher-priority system/developer instructions and safety policy.",
      "",
      "## AGENTS.md", "Source: AGENTS.md", "AGENTS_NOTE",
      "## CLAUDE.md", "Source: CLAUDE.md", "CLAUDE_NOTE",
      "## .omega/team-policy.md", "Source: .omega/team-policy.md", "POLICY_NOTE"
    ].join("\n"));
    const rows = formatProjectInstructionStatus(status, false).split("\n").filter(line => line.trimStart().startsWith("applied"));
    expect(rows).toHaveLength(3);
  });

  it("keeps refused secret imports out of the prompt and both /instructions formats", () => {
    put(".env", "SYNTHETIC_DOTENV=marker-value");
    put(".omega/notes.md", "SYNTHETIC_OMEGA_NOTE");
    put("AGENTS.md", "ROOT_NOTE\n@.env\n@.omega/notes.md");
    const status = collect();
    const outputs = [projectInstructionSystemText(status) ?? "", formatProjectInstructionStatus(status, false), formatProjectInstructionStatus(status, true)];
    for (const output of outputs) expect(output).not.toContain("SYNTHETIC_");
    expect(outputs[0]).toContain("ROOT_NOTE");
    const json = JSON.parse(outputs[2]!).projectInstructions;
    expect(json.sources).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: ".env", included: false, omittedReason: "secret or internal file" }),
      expect.objectContaining({ path: ".omega/notes.md", included: false, omittedReason: "secret or internal file" })
    ]));
  });

  it("escapes control characters in the /instructions preview and keeps them in the prompt", () => {
    put("AGENTS.md", "plain \u001b[2J text \u009b end");
    const status = collect();
    const text = formatProjectInstructionStatus(status, false);
    expect(text).toContain("plain \\x1b[2J text \\x9b end");
    expect(text).not.toMatch(/[\u001b\u009b]/);
    expect(projectInstructionSystemText(status)).toContain("plain \u001b[2J text \u009b end");
  });

  it("names the user file as ~/.omega/AGENTS.md in the prompt and keeps its absolute path for /instructions", () => {
    put("AGENTS.md", "USER_NOTE", homeDir);
    const status = collect();
    const prompt = projectInstructionSystemText(status)!;
    expect(prompt).toContain("## ~/.omega/AGENTS.md\nSource: ~/.omega/AGENTS.md\nUSER_NOTE");
    expect(prompt).not.toContain(homeDir);
    expect(prompt).not.toContain(realpathSync(homeDir));
    expect(formatProjectInstructionStatus(status, false)).toContain(path.join(realpathSync(homeDir), "AGENTS.md"));
  });

  it("exposes layer labels in both /instructions formats and applies matching rules only", () => {
    put("AGENTS.md", "USER_NOTE", homeDir);
    put("AGENTS.md", "ROOT_BEGIN\n@notes/common.md\nROOT_END");
    put("notes/common.md", "IMPORTED_NOTE");
    put("pkg/AGENTS.md", "FOLDER_NOTE");
    put("AGENTS.local.md", "LOCAL_NOTE");
    put(".omega/rules/general.md", "GENERAL_NOTE");
    put(".omega/rules/ts.md", '---\npaths: ["src/**/*.ts"]\n---\nTYPESCRIPT_NOTE');
    const cwd = path.join(workspaceRoot, "pkg");
    const before = projectInstructionSystemText(collect({ cwd, touchedPaths: ["src/main.js"] }));
    expect(before).toContain("GENERAL_NOTE");
    expect(before).not.toContain("TYPESCRIPT_NOTE");
    const status = collect({ cwd, touchedPaths: ["src/nested/main.ts"] });
    const labels = ["user", "project", "folder pkg", "local", "import notes/common.md (from AGENTS.md)",
      "rule general.md", "rule ts.md (paths: src/**/*.ts)"];
    const json = JSON.parse(formatProjectInstructionStatus(status, true)).projectInstructions;
    expect(json.sources.map((s: { layer: string }) => s.layer).sort()).toEqual([...labels].sort());
    const text = formatProjectInstructionStatus(status, false);
    const rows = text.split("\n").filter(line => /^\s*(applied|skipped)\s/.test(line));
    for (const label of labels) expect(rows.some(row => row.includes(label))).toBe(true);
    const prompt = projectInstructionSystemText(status)!;
    expect(prompt).toContain("ROOT_BEGIN\nIMPORTED_NOTE\nROOT_END");
    expect(prompt.match(/IMPORTED_NOTE/g)).toHaveLength(1);
    expect(prompt).toContain("TYPESCRIPT_NOTE");
    expect(status.appliedChars).toBe(["USER_NOTE", "ROOT_BEGIN\nIMPORTED_NOTE\nROOT_END", "FOLDER_NOTE", "LOCAL_NOTE",
      "GENERAL_NOTE", "TYPESCRIPT_NOTE"].join("").length);
  });

  it("shows the exact skip reason in text and JSON even when no files were applied", () => {
    put("AGENTS.md", "WITHHELD_NOTE");
    const status = collect({ trustAllowsFileInstructions: false });
    expect(projectInstructionSystemText(status)).toBeUndefined();
    expect(formatProjectInstructionStatus(status, false)).toContain("not trusted");
    const json = JSON.parse(formatProjectInstructionStatus(status, true)).projectInstructions;
    expect(json.sources).toEqual([expect.objectContaining({ layer: "project", included: false, omittedReason: "not trusted" })]);
  });

  it("loads the caps from persisted chat config and applies both to expanded instructions", () => {
    const instructions = { maxFileChars: 5, maxTotalChars: 9 };
    writeChatConfigFileAtomically(projectChatConfigPath(workspaceRoot), { chat: { instructions } });
    const config = loadChatConfig(workspaceRoot, { OMEGA_HOME: homeDir });
    expect(config.instructions).toEqual(instructions);
    put("AGENTS.md", "@import.md");
    put("import.md", "abcdef");
    put("pkg/AGENTS.md", "123456");
    put("AGENTS.local.md", "beyond cap");
    const status = collect({ config, cwd: path.join(workspaceRoot, "pkg") });
    expect(status.appliedChars).toBe(9);
    expect(status.sources).toEqual(expect.arrayContaining([
      expect.objectContaining({ layer: "project", content: "abcde", truncated: true }),
      expect.objectContaining({ layer: "folder pkg", content: "1234", truncated: true }),
      expect.objectContaining({ layer: "local", included: false, omittedReason: "over the size cap" })
    ]));
    const prompt = projectInstructionSystemText(status)!;
    expect(prompt.match(/abcde/g)).toHaveLength(1);
    expect(prompt).not.toContain("beyond cap");
  });
});
