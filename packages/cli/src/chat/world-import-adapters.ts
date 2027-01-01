/**
 * W3-07 — world-import adapters. One concern: read another agent CLI's on-disk world (chat
 * sessions, instruction files, MCP server config) and normalize it into a single `WorldImportBundle`
 * the orchestrator (world-import.ts) can preview and land. Pure: every filesystem touch goes through
 * an injected `WorldImportFs` port, so unit tests build the foreign world from fixture literals and
 * never read a real disk (the shipped fixtures under `__fixtures__/world-import/` prove the real path
 * through `nodeWorldImportFs`).
 *
 * The adapters ONLY read + normalize — no writes, no network, no secret VALUES surfaced (server
 * `env` values are carried structurally so the consent/probe path can resolve them later, but the
 * preview/landing copy in world-import.ts renders names only). Foreign formats are JSON (no YAML
 * dependency): each tool's layout is grounded in the config locations import-config.ts documents.
 *
 * Grounded layouts (verified against import-config.ts):
 *  - Hermes   (~/.hermes):   sessions/*.json · AGENTS.md|HERMES.md|hermes-agent/AGENTS.md ·
 *                            hermes-agent/mcp.json ({ mcpServers })
 *  - OpenClaw (~/.openclaw):  sessions/*.json|history/*.json · OPENCLAW.md|AGENTS.md +
 *                            openclaw.json ".instructions" · openclaw.json ".mcpServers"
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { parseYamlLite } from "../import/yaml-mcp-lite.js";

/** The import sources that actually round-trip (mirrors import-config.ts + the W1-07 picker set). */
export type ImportToolId = "hermes" | "openclaw";

/** Injectable filesystem port — every side effect a reader needs, nothing more. Never throws. */
export interface WorldImportFs {
  /** File contents, or undefined when missing/unreadable. */
  readFile(filePath: string): string | undefined;
  /** Directory entry names (files + dirs), or [] when missing/unreadable. */
  readdir(dirPath: string): readonly string[];
  /** True when the path exists and is a directory. */
  isDirectory(dirPath: string): boolean;
}

/** A normalized user/assistant turn — the only roles a resumable Omega transcript restores. */
export interface WorldImportMessage {
  readonly role: "user" | "assistant";
  readonly content: string;
}

/** A foreign chat, normalized to what a resumable session record needs. */
export interface WorldImportSession {
  /** Stable id from the source (falls back to the file basename) — makes re-import idempotent-ish. */
  readonly foreignId: string;
  readonly title?: string;
  readonly createdAt?: string;
  readonly messages: readonly WorldImportMessage[];
  /** Non-user/assistant turns (system/tool) dropped during normalization. */
  readonly droppedTurns: number;
}

/** A foreign instruction file, normalized to name + source + content. */
export interface WorldImportInstruction {
  readonly name: string;
  readonly sourcePath: string;
  readonly content: string;
}

/** A foreign MCP server, structurally an `McpProbeTarget`/`McpServerEntry` (consent path input). */
export interface WorldImportServer {
  readonly name: string;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly env?: Record<string, string>;
  readonly url?: string;
  readonly authTokenEnv?: string;
  readonly headers?: Record<string, string>;
}

export interface WorldImportBundle {
  readonly tool: ImportToolId;
  readonly home: string;
  readonly found: boolean;
  readonly sessions: readonly WorldImportSession[];
  readonly instructions: readonly WorldImportInstruction[];
  readonly servers: readonly WorldImportServer[];
  /** Human, non-fatal notes (unparseable files, empty sessions) — surfaced honestly in the preview. */
  readonly warnings: readonly string[];
}

const TITLE_MAX = 120;

/** Node-backed `WorldImportFs`: sync fs, every operation guarded so a reader never throws. */
export function nodeWorldImportFs(): WorldImportFs {
  return {
    readFile(filePath) {
      try {
        return readTextFileSync(filePath);
      } catch {
        return undefined;
      }
    },
    readdir(dirPath) {
      try {
        return readdirSync(dirPath);
      } catch {
        return [];
      }
    },
    isDirectory(dirPath) {
      try {
        return statSync(dirPath).isDirectory();
      } catch {
        return false;
      }
    }
  };
}

/** The tool's config home (honors HOME/USERPROFILE) — mirrors import-config.ts `homeFor`. */
export function worldImportHome(tool: ImportToolId, env: NodeJS.ProcessEnv = process.env): string {
  const root = env.HOME ?? env.USERPROFILE ?? homedir();
  return path.join(root, tool === "hermes" ? ".hermes" : ".openclaw");
}

function readJson(fs: WorldImportFs, filePath: string): unknown {
  const raw = fs.readFile(filePath);
  if (raw === undefined) {
    return undefined;
  }
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Map a foreign role token onto Omega's user/assistant transcript roles (undefined ⇒ drop the turn). */
function normalizeRole(role: unknown): "user" | "assistant" | undefined {
  const token = typeof role === "string" ? role.trim().toLowerCase() : "";
  if (token === "user" || token === "human") {
    return "user";
  }
  if (token === "assistant" || token === "ai" || token === "model" || token === "bot") {
    return "assistant";
  }
  return undefined;
}

/** Parse one session document → a normalized session (undefined when it has no usable turn). */
function parseSession(doc: unknown, fallbackId: string): WorldImportSession | undefined {
  const obj = asRecord(doc);
  if (obj === undefined) {
    return undefined;
  }
  const rawMessages = Array.isArray(obj.messages) ? obj.messages : [];
  const messages: WorldImportMessage[] = [];
  let dropped = 0;
  for (const entry of rawMessages) {
    const msg = asRecord(entry);
    const role = normalizeRole(msg?.role);
    const content = msg?.content;
    if (role !== undefined && typeof content === "string" && content.length > 0) {
      messages.push({ role, content });
    } else {
      dropped += 1;
    }
  }
  if (messages.length === 0) {
    return undefined;
  }
  const foreignId = typeof obj.id === "string" && obj.id.length > 0 ? obj.id : fallbackId;
  const title = typeof obj.title === "string" && obj.title.trim().length > 0
    ? beginningWithoutSecrets(obj.title.trim(), TITLE_MAX)
    : undefined;
  const createdAt = typeof obj.created_at === "string"
    ? obj.created_at
    : typeof obj.createdAt === "string" ? obj.createdAt : undefined;
  return {
    foreignId,
    ...(title !== undefined ? { title } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    messages,
    droppedTurns: dropped
  };
}

/** Read `*.json` session docs from the first present of the given relative dirs. */
function readSessions(
  fs: WorldImportFs,
  home: string,
  relDirs: readonly string[],
  warnings: string[]
): WorldImportSession[] {
  const out: WorldImportSession[] = [];
  const seen = new Set<string>();
  for (const rel of relDirs) {
    const dir = path.join(home, rel);
    if (!fs.isDirectory(dir)) {
      continue;
    }
    for (const name of [...fs.readdir(dir)].sort()) {
      if (!name.endsWith(".json")) {
        continue;
      }
      const doc = readJson(fs, path.join(dir, name));
      if (doc === undefined) {
        warnings.push(`${rel}/${name}: not valid JSON — skipped`);
        continue;
      }
      const session = parseSession(doc, name.replace(/\.json$/i, ""));
      if (session === undefined) {
        warnings.push(`${rel}/${name}: no user/assistant turns — skipped`);
        continue;
      }
      if (seen.has(session.foreignId)) {
        continue;
      }
      seen.add(session.foreignId);
      out.push(session);
    }
  }
  return out;
}

/** Read the instruction files that exist among the tool's candidate paths (non-empty only). */
function readInstructionFiles(
  fs: WorldImportFs,
  home: string,
  relPaths: readonly string[]
): WorldImportInstruction[] {
  const out: WorldImportInstruction[] = [];
  const seen = new Set<string>();
  for (const rel of relPaths) {
    const content = fs.readFile(path.join(home, rel));
    if (content === undefined || content.trim().length === 0) {
      continue;
    }
    const name = rel.replace(/[/\\]/g, "-");
    if (seen.has(name)) {
      continue;
    }
    seen.add(name);
    out.push({ name, sourcePath: rel, content });
  }
  return out;
}

/** Normalize an `{ mcpServers: { name: {...} } }` map into `WorldImportServer[]`. */
function parseMcpServers(doc: unknown): WorldImportServer[] {
  const servers = asRecord(asRecord(doc)?.mcpServers);
  if (servers === undefined) {
    return [];
  }
  const out: WorldImportServer[] = [];
  for (const [name, raw] of Object.entries(servers)) {
    const cfg = asRecord(raw);
    if (cfg === undefined) {
      continue;
    }
    const command = typeof cfg.command === "string" ? cfg.command : undefined;
    const url = typeof cfg.url === "string" ? cfg.url : undefined;
    if (command === undefined && url === undefined) {
      continue;
    }
    const args = Array.isArray(cfg.args) ? cfg.args.filter((a): a is string => typeof a === "string") : undefined;
    const envRec = asRecord(cfg.env);
    const env = envRec === undefined
      ? undefined
      : Object.fromEntries(Object.entries(envRec).filter(([, v]) => typeof v === "string")) as Record<string, string>;
    const headersRec = asRecord(cfg.headers);
    const headers = headersRec === undefined
      ? undefined
      : Object.fromEntries(Object.entries(headersRec).filter(([, v]) => typeof v === "string")) as Record<string, string>;
    // Accept both camelCase (Omega) and snake_case (foreign) for the bearer-token env var name.
    const authTokenEnv = typeof cfg.authTokenEnv === "string"
      ? cfg.authTokenEnv
      : typeof cfg.auth_token_env === "string" ? cfg.auth_token_env : undefined;
    out.push({
      name,
      ...(command !== undefined ? { command } : {}),
      ...(args !== undefined && args.length > 0 ? { args } : {}),
      ...(env !== undefined && Object.keys(env).length > 0 ? { env } : {}),
      ...(url !== undefined ? { url } : {}),
      ...(authTokenEnv !== undefined ? { authTokenEnv } : {}),
      ...(headers !== undefined && Object.keys(headers).length > 0 ? { headers } : {})
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** Test seam: exercise the `{ mcpServers }` normalizer directly. */
export function parseMcpServersForTest(doc: unknown): WorldImportServer[] {
  return parseMcpServers(doc);
}

/** Parse `{ mcp_servers }` (YAML) or `{ mcpServers }` (JSON) from a Hermes config object. */
function parseHermesConfigServers(doc: unknown): WorldImportServer[] {
  const rec = asRecord(doc);
  if (rec === undefined) return [];
  const rawMap = asRecord(rec.mcp_servers) ?? asRecord(rec.mcpServers);
  return rawMap === undefined ? [] : parseMcpServers({ mcpServers: rawMap });
}

/** Read + normalize a Hermes world (real `~/.hermes/config.yaml` + named profiles + legacy JSON fallback). */
function readHermes(fs: WorldImportFs, home: string, warnings: string[]): Omit<WorldImportBundle, "tool" | "home" | "found" | "warnings"> {
  const sessions = readSessions(fs, home, ["sessions", "history"], warnings);
  const instructions = readInstructionFiles(fs, home, ["SOUL.md", "AGENTS.md", "HERMES.md", path.join("memories", "MEMORY.md"), path.join("hermes-agent", "AGENTS.md")]);
  const byName = new Map<string, WorldImportServer>();
  const add = (list: readonly WorldImportServer[]): void => {
    for (const srv of list) {
      if (!byName.has(srv.name)) byName.set(srv.name, srv);
    }
  };
  for (const yamlName of ["config.yaml", "config.yml"] as const) {
    const raw = fs.readFile(path.join(home, yamlName));
    if (raw !== undefined) add(parseHermesConfigServers(parseYamlLite(raw)));
  }
  const profilesDir = path.join(home, "profiles");
  if (fs.isDirectory(profilesDir)) {
    for (const profile of [...fs.readdir(profilesDir)].sort()) {
      for (const yamlName of ["config.yaml", "config.yml"] as const) {
        const raw = fs.readFile(path.join(profilesDir, profile, yamlName));
        if (raw !== undefined) add(parseHermesConfigServers(parseYamlLite(raw)));
      }
    }
  }
  add(parseHermesConfigServers(readJson(fs, path.join(home, "mcp.json"))));
  add(parseHermesConfigServers(readJson(fs, path.join(home, "hermes-agent", "mcp.json"))));
  const servers = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
  return { sessions, instructions, servers };
}

/** Read + normalize an OpenClaw world (instructions can also live inline in openclaw.json). */
function readOpenClaw(fs: WorldImportFs, home: string, warnings: string[]): Omit<WorldImportBundle, "tool" | "home" | "found" | "warnings"> {
  const sessions = readSessions(fs, home, ["sessions", "history"], warnings);
  const instructions = readInstructionFiles(fs, home, ["OPENCLAW.md", "AGENTS.md"]);
  const config = readJson(fs, path.join(home, "openclaw.json"));
  const inline = asRecord(config)?.instructions;
  if (typeof inline === "string" && inline.trim().length > 0) {
    instructions.push({ name: "openclaw.json-instructions", sourcePath: "openclaw.json (instructions)", content: inline });
  }
  const servers = parseMcpServers(config);
  return { sessions, instructions, servers };
}

/**
 * Read another agent CLI's world into a normalized bundle. Never throws; a missing home yields
 * `found:false` with empty collections. `home` defaults to the tool's on-disk config home.
 */
export function readWorldImportBundle(
  tool: ImportToolId,
  fs: WorldImportFs = nodeWorldImportFs(),
  home: string = worldImportHome(tool)
): WorldImportBundle {
  const found = fs.isDirectory(home);
  const warnings: string[] = [];
  if (!found) {
    return { tool, home, found: false, sessions: [], instructions: [], servers: [], warnings };
  }
  const parsed = tool === "hermes" ? readHermes(fs, home, warnings) : readOpenClaw(fs, home, warnings);
  return { tool, home, found: true, ...parsed, warnings };
}

/** Build a `WorldImportFs` from an in-memory `{ relPath: contents }` map (test seam). */
export function fixtureWorldImportFs(root: string, files: Readonly<Record<string, string>>): WorldImportFs {
  const norm = (p: string): string => path.resolve(p);
  const rootAbs = norm(root);
  const abs = new Map<string, string>();
  for (const [rel, contents] of Object.entries(files)) {
    abs.set(norm(path.join(rootAbs, rel)), contents);
  }
  const dirs = new Set<string>();
  for (const filePath of abs.keys()) {
    let dir = path.dirname(filePath);
    while (dir.length >= rootAbs.length && dir.startsWith(path.parse(rootAbs).root)) {
      dirs.add(dir);
      const parent = path.dirname(dir);
      if (parent === dir) {
        break;
      }
      dir = parent;
    }
  }
  return {
    readFile: (filePath) => abs.get(norm(filePath)),
    readdir: (dirPath) => {
      const target = norm(dirPath);
      const names = new Set<string>();
      for (const filePath of abs.keys()) {
        if (path.dirname(filePath) === target) {
          names.add(path.basename(filePath));
        }
      }
      for (const dir of dirs) {
        if (path.dirname(dir) === target) {
          names.add(path.basename(dir));
        }
      }
      return [...names];
    },
    isDirectory: (dirPath) => dirs.has(norm(dirPath))
  };
}

// Imported last (hoisted) so the lines above keep their numbers.
import { readTextFileSync } from "../json-file.js";
import { beginningWithoutSecrets } from "./shown-secrets.js";
