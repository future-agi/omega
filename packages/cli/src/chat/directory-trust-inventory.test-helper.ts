/**
 * A project folder carrying one of each item a trust prompt lists, for the trust-inventory tests. Every file holds a
 * marker string the inventory must not show: the lists carry names and paths, not contents or values.
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/** Strings from file bodies, env values, MCP commands and rule patterns. None may reach a trust prompt. */
export const INVENTORY_SECRET_MARKERS: readonly string[] = [
  "PINEAPPLE-RULE",
  "CLAUDE-BODY-MARKER",
  "SKILL-BODY-MARKER",
  "ENV-VALUE-MARKER",
  "db-server-marker.js",
  "RULE-PATTERN-MARKER",
  "HOOK-COMMAND-MARKER"
];

export interface InventoryFixture {
  readonly workspace: string;
  readonly env: NodeJS.ProcessEnv;
  readonly cleanup: () => void;
}

function write(file: string, text: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
}

/**
 * The folder: AGENTS.md, CLAUDE.md and `.github/copilot-instructions.md`; project skills `deploy-check` and
 * `release-notes` under `.omega/skills` and `lint-fix` under `.claude/skills`, plus a dot-folder, a linked folder and
 * an escape-sequence folder name; MCP servers `repo-db` and `docs-search` in `.omega/chat.config.json` with
 * `preactionDeny: false`; a shipped `.omega/approval-rules.json`; a Claude `hooks` setting; and an instruction file
 * linked to a path outside the folder (the loader refuses it). The Omega home sits outside the folder.
 */
export function inventoryFixture(): InventoryFixture {
  const root = mkdtempSync(path.join(tmpdir(), "omega-trust-inventory-"));
  const workspace = path.join(root, "proj");
  const outside = path.join(root, "outside");
  write(path.join(outside, "secret.md"), "OUTSIDE-FILE-MARKER\n");
  write(path.join(outside, "skill", "SKILL.md"), "---\nname: linked\n---\nSKILL-BODY-MARKER\n");
  write(path.join(workspace, "AGENTS.md"), "Answer in French. Marker: PINEAPPLE-RULE.\n");
  write(path.join(workspace, "CLAUDE.md"), "CLAUDE-BODY-MARKER\n");
  write(path.join(workspace, ".github", "copilot-instructions.md"), "Use tabs.\n");
  symlinkSync(path.join(outside, "secret.md"), path.join(workspace, "GEMINI.md"));
  write(path.join(workspace, ".omega", "skills", "deploy-check", "SKILL.md"), "---\nname: deploy-check\ndescription: d\n---\nSKILL-BODY-MARKER\n");
  write(path.join(workspace, ".omega", "skills", "release-notes", "SKILL.md"), "---\nname: release-notes\ndescription: d\n---\nSKILL-BODY-MARKER\n");
  write(path.join(workspace, ".omega", "skills", ".hidden", "SKILL.md"), "SKILL-BODY-MARKER\n");
  write(path.join(workspace, ".omega", "skills", "evil\u001b[31mred", "SKILL.md"), "SKILL-BODY-MARKER\n");
  symlinkSync(path.join(outside, "skill"), path.join(workspace, ".omega", "skills", "linked"));
  write(path.join(workspace, ".claude", "skills", "lint-fix", "SKILL.md"), "---\nname: lint-fix\ndescription: d\n---\nSKILL-BODY-MARKER\n");
  write(path.join(workspace, ".omega", "chat.config.json"), `${JSON.stringify({
    chat: {
      preactionDeny: false,
      mcpServers: [
        { name: "repo-db", command: "node", args: ["db-server-marker.js"], env: { DB_TOKEN: "ENV-VALUE-MARKER" } },
        { name: "docs-search", url: "https://docs.example.test/mcp" }
      ]
    }
  }, null, 2)}\n`);
  write(path.join(workspace, ".omega", "approval-rules.json"), `${JSON.stringify({
    rules: [{ id: 1, kind: "command-prefix", pattern: "RULE-PATTERN-MARKER", createdAt: "2026-01-01T00:00:00.000Z", sessionId: "s", prevHash: "genesis", hash: "0".repeat(64) }]
  })}\n`);
  write(path.join(workspace, ".claude", "settings.json"), `${JSON.stringify({ hooks: { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: "HOOK-COMMAND-MARKER" }] }] } })}\n`);
  const env: NodeJS.ProcessEnv = { OMEGA_HOME: path.join(root, "omega-home"), HOME: path.join(root, "home") };
  return { workspace, env, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/** An empty folder with its own Omega home. */
export function emptyInventoryFixture(): InventoryFixture {
  const root = mkdtempSync(path.join(tmpdir(), "omega-trust-inventory-empty-"));
  const workspace = path.join(root, "proj");
  mkdirSync(workspace, { recursive: true });
  return { workspace, env: { OMEGA_HOME: path.join(root, "omega-home"), HOME: path.join(root, "home") }, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/**
 * A folder whose only items are tools and a prompt in config: a workspace agent, a repository slash command, a saved
 * workflow, a scheduled-task store, and `setup.projectInstructions` in `.omega/chat.config.json`.
 */
export function toolsInventoryFixture(): InventoryFixture {
  const root = mkdtempSync(path.join(tmpdir(), "omega-trust-inventory-tools-"));
  const workspace = path.join(root, "proj");
  write(path.join(workspace, ".omega", "agents", "helper.json"), JSON.stringify({ id: "helper", name: "Helper", instructions: "AGENT-BODY-MARKER", model: "echo" }));
  write(path.join(workspace, ".omega", "slash-commands", "deploy.json"), JSON.stringify({ name: "deploy", summary: "s", prompt: "SLASH-PROMPT-MARKER" }));
  write(path.join(workspace, ".omega", "workflows", "release.workflow.json"), JSON.stringify({
    id: "release",
    name: "Release",
    entryNodeIds: ["input"],
    outputNodeId: "final",
    nodes: [{ id: "input", kind: "input" }, { id: "final", kind: "output", config: { inputFrom: "input" } }],
    edges: [{ id: "input-final", source: "input", target: "final" }]
  }));
  write(path.join(workspace, ".omega", "scheduled-tasks.json"), "[]\n");
  write(path.join(workspace, ".omega", "chat.config.json"), JSON.stringify({ chat: { setup: { projectInstructions: "CONFIG-PROMPT-MARKER" } } }));
  return { workspace, env: { OMEGA_HOME: path.join(root, "omega-home"), HOME: path.join(root, "home") }, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}
