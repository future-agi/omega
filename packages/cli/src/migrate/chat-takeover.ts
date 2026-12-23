/**
 * The half of a migration that the chat uses. `apply.ts` writes the files in the folder; this puts the MCP servers in
 * the person's own Omega settings (the only place the chat starts servers from), names the instructions that only the
 * other tool read, and says in plain words what the next chat has and what was only noted.
 */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ensureWorkspaceOmegaDirGitignore } from "../chat/omega-dir-gitignore.js";
import { ensurePrivateOmegaDir } from "../chat/omega-dir.js";
import { connectHomeDir } from "../connect/store.js";
import { importedServerNotes, mcpSettingsEntry } from "../import/mcp-normalize.js";
import type { ImportedMcpServer } from "../import/types.js";
import { applyMigrationPlan, rollbackMigration } from "./apply.js";
import type {
  DetectedInstruction,
  DetectedMcpServer,
  MigrationApplyResult,
  MigrationPlan,
  MigrationRollbackResult,
} from "./types.js";

/** The server as the other tool holds it, keys included. Kept beside the plan, which is printed and serialized. */
const carried = new WeakMap<DetectedMcpServer, ImportedMcpServer>();

export function carryServer(detected: DetectedMcpServer, server: ImportedMcpServer): void {
  carried.set(detected, server);
}

/** True when both were written with the same settings, whatever tool they come from. */
export function sameSettings(one: DetectedMcpServer, other: DetectedMcpServer): boolean {
  if (one === other) return true;
  const [a, b] = [carried.get(one), carried.get(other)];
  if (a === undefined || b === undefined) return false;
  const settings = (server: ImportedMcpServer): string =>
    JSON.stringify({ ...mcpSettingsEntry(server.written ?? server), name: "" });
  return settings(a) === settings(b);
}

/** Files in a folder that the chat reads by itself. */
const READ_BY_CHAT =
  /^(?:AGENTS\.md|CLAUDE\.md|GEMINI\.md|\.cursorrules|\.cursor\/rules(?:\.md|\/.*)|\.github\/copilot-instructions\.md)$/;
/** The chat reads this much of one instruction file. */
const INSTRUCTION_FILE_CHARS = 8_000;

interface InstructionBlock {
  readonly start: string;
  readonly end: string;
  readonly body: string;
  /** The file it comes from, as it is named to the person. */
  readonly from: string;
}

/** The file in the Omega home that every chat reads as the person's own instructions, as it is named to them. */
export const OWN_INSTRUCTIONS = "~/.omega/AGENTS.md";

/** The instructions the chat would not see otherwise, in the marked blocks `/import agents apply` writes too. */
export function chatInstructionBlocks(
  plan: Pick<MigrationPlan, "workspaceRoot" | "instructions">,
  own = false,
): InstructionBlock[] {
  return plan.instructions
    .filter((item) => (item.own === true) === own && (own || !readByChat(item, plan.workspaceRoot)))
    .map((item) => {
      const shown = item.displayPath.replace(/\\/g, "/").replace(/^~\//, "");
      const name = (shown === ".codex/AGENTS.md" ? "AGENTS.md" : shown).replace(/\//g, "-");
      const start = `<!-- omega:local-import local:${item.sourceId}:${name} START -->`;
      const end = `<!-- omega:local-import local:${item.sourceId}:${name} END -->`;
      return {
        start,
        end,
        body: `${start}\n# Imported from ${item.sourceId}: ${name}\n\n${item.content}\n${end}`,
        from: item.displayPath,
      };
    });
}

/** `text` with every block in it once, new ones at the end. */
export function withBlocks(text: string, blocks: readonly InstructionBlock[]): string {
  let next = text;
  for (const { start, end, body } of blocks) {
    const from = next.indexOf(start);
    const to = from < 0 ? -1 : next.indexOf(end, from);
    next =
      to < 0 ? `${next}\n${body}\n` : `${next.slice(0, from)}${body}${next.slice(to + end.length)}`;
  }
  return next;
}

function readByChat(item: DetectedInstruction, workspaceRoot: string): boolean {
  return READ_BY_CHAT.test(path.relative(workspaceRoot, item.sourcePath).replace(/\\/g, "/"));
}

const SERVERS_FILE = "chat-servers.json";
const fingerprint = (entry: unknown): string =>
  createHash("sha256").update(JSON.stringify(entry)).digest("hex");
const list = (names: readonly string[]): string =>
  names.length > 12
    ? `${names.slice(0, 12).join(", ")} and ${names.length - 12} more`
    : names.join(", ");
const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? "" : "s"}`;

export interface ChatMigration {
  readonly applied: MigrationApplyResult;
  /** What the next chat has now, and what a person has to do, one line each. */
  readonly notes: readonly string[];
}

/** Apply a plan and bring it into the chat of the person `env` belongs to. */
export async function migrateIntoChat(
  plan: MigrationPlan,
  options: { readonly env: NodeJS.ProcessEnv; readonly dryRun?: boolean },
): Promise<ChatMigration> {
  const applied = applyMigrationPlan(plan, options.dryRun === true ? { dryRun: true } : {});
  if (!applied.ok) return { applied, notes: [] };
  if (applied.backupDir !== undefined) ensureWorkspaceOmegaDirGitignore(plan.workspaceRoot);
  const servers = await serversIntoChat(plan, applied, options.env);
  const own = ownInstructionsIntoChat(plan, applied, options.env);
  if (applied.backupDir !== undefined && servers.added.length + own.added.length > 0) {
    writeFileSync(
      path.join(applied.backupDir, SERVERS_FILE),
      `${JSON.stringify({ version: 1, servers: servers.added, instructions: own.added }, null, 2)}\n`,
      { mode: 0o600 },
    );
  }
  const notes = [
    ...servers.notes,
    ...own.notes,
    ...folderNotes(plan, applied),
    ...(plan.warnings ?? []).map((line) => `⚠ ${line}`),
  ];
  return { applied, notes };
}

/** What went into the person's own files: the notes about it, and what a rollback takes out again. */
interface Brought {
  readonly added: readonly { readonly name: string; readonly sha256: string }[];
  readonly notes: readonly string[];
}

/**
 * The person's own instructions, in the file that every chat reads as theirs. No backup holds that file, so a block
 * that is already in it stays as it is: the person may have changed it since.
 */
function ownInstructionsIntoChat(
  plan: MigrationPlan,
  applied: MigrationApplyResult,
  env: NodeJS.ProcessEnv,
): Brought {
  const blocks = chatInstructionBlocks(plan, true);
  if (blocks.length === 0) return { added: [], notes: [] };
  const file = path.join(connectHomeDir(env), "AGENTS.md");
  try {
    const text = readOwnInstructions(file);
    const fresh = blocks.filter((item) => !text.includes(item.start));
    const kept = blocks.filter((item) => !fresh.includes(item)).map((item) => item.from);
    const what = plural(fresh.length, "personal instruction file");
    const next = withBlocks(text, fresh);
    if (fresh.length > 0 && !applied.dryRun) writeOwnInstructions(file, next);
    const copied = applied.dryRun
      ? `Would copy ${what} to ${file}, which every chat reads as your own.`
      : `${what} copied to ${file}, which every chat reads as your own.` +
        (next.length > INSTRUCTION_FILE_CHARS
          ? ` It reads the first ${INSTRUCTION_FILE_CHARS} characters and there are ${next.length}: shorten that file.`
          : "");
    return {
      added: applied.dryRun
        ? []
        : fresh.map((item) => ({ name: item.start, sha256: fingerprint(item.body) })),
      notes: [
        ...(fresh.length > 0 ? [copied] : []),
        ...(kept.length > 0
          ? [
              `Your personal instructions are already in ${file} and left as they are there: ${list(kept)}.`,
            ]
          : []),
      ],
    };
  } catch (error) {
    return {
      added: [],
      notes: [
        `⚠ Personal instructions not copied: ${error instanceof Error ? error.message : String(error)}. They stay where they are: ${list(plan.instructions.filter((item) => item.own === true).map((item) => item.displayPath))}.`,
      ],
    };
  }
}

function readOwnInstructions(file: string): string {
  const there = lstatSync(file, { throwIfNoEntry: false });
  if (there === undefined) return "";
  // The chat does not read a link here.
  if (!there.isFile()) throw new Error(`${file} is not a plain file`);
  return readFileSync(file, "utf8");
}

function writeOwnInstructions(file: string, text: string): void {
  ensurePrivateOmegaDir(path.dirname(file));
  const mode = (lstatSync(file, { throwIfNoEntry: false })?.mode ?? 0o600) & 0o777;
  const next = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(next, text, { mode, flag: "wx" });
    renameSync(next, file);
  } finally {
    rmSync(next, { force: true });
  }
}

/** Take the blocks out again that a migration added, except ones changed since. */
function removeOwnInstructions(added: ReadonlyMap<unknown, unknown>, file: string): number {
  const text = readOwnInstructions(file);
  let next = text;
  let gone = 0;
  for (const start of added.keys()) {
    if (typeof start !== "string" || !/^<!-- omega:local-import .* START -->$/.test(start))
      continue;
    const end = start.replace(/ START -->$/, " END -->");
    const from = next.indexOf(start);
    const to = from < 0 ? -1 : next.indexOf(end, from);
    if (to < 0 || fingerprint(next.slice(from, to + end.length)) !== added.get(start)) continue;
    next = next.slice(0, from).replace(/\n$/, "") + next.slice(to + end.length).replace(/^\n/, "");
    gone += 1;
  }
  if (gone > 0 && next.trim() === "") rmSync(file, { force: true });
  else if (gone > 0) writeOwnInstructions(file, next);
  return gone;
}

async function serversIntoChat(
  plan: MigrationPlan,
  applied: MigrationApplyResult,
  env: NodeJS.ProcessEnv,
): Promise<Brought> {
  const found = plan.mcpServers.flatMap((detected) => {
    const server = carried.get(detected);
    return server === undefined ? [] : [{ server, fromFolder: detected.fromFolder === true }];
  });
  if (found.length === 0) return { added: [], notes: [] };
  const { addMcpServer, configuredServerNames, scopeFile } = await import("../mcp-command.js");
  const io = { env };
  const file = scopeFile("user", io);
  const have = new Set(configuredServerNames("user", io).map((name) => name.toLowerCase()));
  const fresh = found.filter(({ server }) => !have.has(server.name.toLowerCase()));
  const kept = found.filter((item) => !fresh.includes(item)).map(({ server }) => server.name);
  if (applied.dryRun)
    return {
      added: [],
      notes:
        fresh.length === 0
          ? []
          : [
              `Would add ${plural(fresh.length, "MCP server")} to ${file}, with the keys they use: ${list(fresh.map(({ server }) => server.name))}.`,
            ],
    };

  const added: { name: string; sha256: string }[] = [];
  let failed: string | undefined;
  try {
    for (const { server, fromFolder } of fresh) {
      const entry = mcpSettingsEntry(server, !fromFolder && server.enabled !== false);
      addMcpServer(entry, "user", io);
      added.push({ name: entry.name, sha256: fingerprint(entry) });
    }
  } catch (error) {
    failed = error instanceof Error ? error.message : String(error);
  }

  const landed = fresh.slice(0, added.length);
  const on = landed
    .filter(({ server, fromFolder }) => !fromFolder && server.enabled !== false)
    .map(({ server }) => server.name);
  const fromFolder = landed.filter((item) => item.fromFolder).map(({ server }) => server.name);
  const notes = [
    ...(on.length > 0
      ? [
          `${plural(on.length, "MCP server")} added to ${file}, so the next chat starts ${on.length === 1 ? "it" : "them"}: ${list(on)}.`,
        ]
      : []),
    ...(fromFolder.length > 0
      ? [
          `Added but switched off, because a file in this folder names ${fromFolder.length === 1 ? "it" : "them"}: ${list(fromFolder)}. Look at what ${fromFolder.length === 1 ? "it runs, then turn it" : "they run, then turn one"} on with: omega mcp enable ${quoted(fromFolder[0]!)}`,
        ]
      : []),
    ...(kept.length > 0
      ? [`Already in your Omega settings and left as they are: ${list(kept)}.`]
      : []),
    ...importedServerNotes(
      landed.map((item) => (item.fromFolder ? withoutOff(item.server) : item.server)),
      file,
    ),
    ...(failed !== undefined
      ? [`⚠ ${plural(fresh.length - added.length, "MCP server")} not added: ${failed}`]
      : []),
  ];
  return { added, notes };
}

/** A server of the folder is off anyway; it is not named a second time as "off in the other tool". */
function withoutOff({ enabled: _off, ...server }: ImportedMcpServer): ImportedMcpServer {
  return server;
}

const quoted = (name: string): string => (/^[\w.-]+$/.test(name) ? name : `"${name}"`);

function folderNotes(plan: MigrationPlan, applied: MigrationApplyResult): string[] {
  const notes: string[] = [];
  const blocks = chatInstructionBlocks(plan);
  if (blocks.length > 0 && !applied.dryRun) {
    const file = path.join(plan.workspaceRoot, ".omega", "instructions.md");
    const chars = existsSync(file) ? readFileSync(file, "utf8").length : 0;
    notes.push(
      `${plural(blocks.length, "instruction file")} copied to .omega/instructions.md, which the chat reads in this folder once you trust it.` +
        (chars > INSTRUCTION_FILE_CHARS
          ? ` It reads the first ${INSTRUCTION_FILE_CHARS} characters and there are ${chars}: shorten that file.`
          : ""),
    );
  }
  const model = plan.providerPref?.model;
  if (model !== undefined)
    notes.push(
      `Your model there was ${model}. Omega keeps its own choice: pick a model with /model in the chat.`,
    );
  const noted = [
    ...new Set(
      plan.rulesAndHooks.filter((item) => item.kind !== "rule").map((item) => `${item.kind}s`),
    ),
  ];
  if (noted.length > 0)
    notes.push(`Noted in .omega/migrated-rules.json, not used by the chat: ${noted.join(", ")}.`);
  return notes;
}

export interface ChatMigrationUndo {
  readonly rolled: MigrationRollbackResult;
  readonly notes: readonly string[];
}

/** Roll a migration back and take the servers it added out of the person's settings, except ones changed since. */
export async function undoMigration(
  workspaceRoot: string,
  backupId: string | undefined,
  env: NodeJS.ProcessEnv,
): Promise<ChatMigrationUndo> {
  const rolled = rollbackMigration(workspaceRoot, backupId);
  if (!rolled.ok) return { rolled, notes: [] };
  const record = path.join(
    path.resolve(workspaceRoot),
    ".omega",
    "backups",
    rolled.backupId,
    SERVERS_FILE,
  );
  let servers = new Map<unknown, unknown>();
  let instructions = servers;
  try {
    const parsed = JSON.parse(readFileSync(record, "utf8")) as {
      servers?: unknown;
      instructions?: unknown;
    };
    servers = recorded(parsed.servers);
    instructions = recorded(parsed.instructions);
  } catch {
    return { rolled, notes: [] };
  }
  const notes = await takeServersOut(servers, env);
  if (instructions.size > 0) {
    const file = path.join(connectHomeDir(env), "AGENTS.md");
    try {
      const gone = removeOwnInstructions(instructions, file);
      if (gone > 0)
        notes.push(`${plural(gone, "personal instruction file")} taken out of ${file} again.`);
    } catch (error) {
      notes.push(
        `⚠ The personal instructions stay in ${file}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return { rolled, notes };
}

/** Names and fingerprints from the record of a migration. The file lies in the folder, so nothing in it is taken for granted. */
function recorded(value: unknown): Map<unknown, unknown> {
  const items = Array.isArray(value) ? (value as unknown[]) : [];
  return new Map(
    items.flatMap((item) =>
      item !== null && typeof item === "object" && "name" in item && "sha256" in item
        ? [[item.name, item.sha256] as const]
        : [],
    ),
  );
}

async function takeServersOut(
  added: ReadonlyMap<unknown, unknown>,
  env: NodeJS.ProcessEnv,
): Promise<string[]> {
  if (added.size === 0) return [];
  const { removeMcpServers, scopeFile } = await import("../mcp-command.js");
  try {
    const gone = removeMcpServers((entry) => added.get(entry.name) === fingerprint(entry), "user", {
      env,
    });
    return gone.length === 0
      ? []
      : [`${plural(gone.length, "MCP server")} taken out of ${scopeFile("user", { env })} again.`];
  } catch (error) {
    return [
      `⚠ The MCP servers stay in your settings: ${error instanceof Error ? error.message : String(error)}`,
    ];
  }
}
