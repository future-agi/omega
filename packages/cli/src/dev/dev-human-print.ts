// What `omega dev` prints in a terminal (STUDIO-10X §6.1): five lines and nothing else unless something is wrong (four when
// OMEGA_STUDIO_TOKEN gave the key, which no key file holds).
// One concern, pure: the lines from what started. A script or CI (output that is not a terminal) gets the longer
// listing of dev-print.ts instead, which tools read.
//
//   Studio is open at http://127.0.0.1:4191  (opened in your browser; press o to open it again)
//   Key: .omega/studio.key (only you can read it; paste it when Studio asks for the Studio key)
//   Project support-desk · 3 agents ready · Omega
//   Models: gemini-3.5-flash (Vertex) · conversations are kept in .omega/studio/studio.sqlite on this machine
//   Press o to open Studio, q to stop
//
// An agent that did not load adds one line under line 2 with its fix; an agent the server cannot run adds one with
// why. Nothing here prints a key unless the page was not opened, and then only in the link to open, or when a
// Future AGI app may frame Studio: then its "Open in Future AGI" link (the key in its fragment) follows line 1.

import path from "node:path";
import type { StudioProject } from "@omega/studio";
import { omegaDocsUrl } from "../docs-urls.js";
import type { StudioOpenResult } from "./dev-open.js";

export interface StudioDevHumanInput {
  /** `http://127.0.0.1:4191` */
  readonly url: string;
  /** The link with the key, printed only when the page was not opened. */
  readonly pageUrl: string;
  /** What opening the page did; undefined when it was not asked to (`--no-open`). */
  readonly opened: StudioOpenResult | undefined;
  readonly project: Pick<StudioProject, "name" | "entries" | "source">;
  /** Entry ids the server can run (the rest are listed but cannot run here). */
  readonly runnable: ReadonlySet<string>;
  /** Line 3's first half (dev-models.ts `modelsLine`). */
  readonly models: string;
  readonly storePath: string;
  readonly root: string;
  /** Whether `o` and `q` work (stdin is a terminal). */
  readonly keys: boolean;
  /** "Open in Future AGI: <link>" when a Future AGI app may frame Studio (--embed-origin, FI_APP_URL or FI keys). */
  readonly platformLine?: string;
  /** True when OMEGA_STUDIO_TOKEN gave the key: `pageUrl` is then the plain address, as the terminal masks that value. */
  readonly keyFromVariable?: boolean;
  /** The project's key file (`.omega/studio.key`) when the link's key is kept there; not when OMEGA_STUDIO_TOKEN gave it. */
  readonly keyFile?: string;
  /** True when others may read that file (dev-key.ts `shared`). */
  readonly keyShared?: boolean;
  /** Why the key is a new one, or that this drive cannot keep it (dev-key.ts `note`). */
  readonly keyNote?: string;
  /** The page is switched off (`--disable-routes ui`): there is nothing to open, only the API. */
  readonly pageOff?: boolean;
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

/** Line 1: where Studio is, and whether it opened; the link with the key only when the page did not open. */
export function whereLine(input: Pick<StudioDevHumanInput, "url" | "pageUrl" | "opened" | "keys">): string {
  if (input.opened?.opened === true) {
    return `Studio is open at ${input.url}  (opened in your browser${input.keys ? "; press o to open it again" : ""})`;
  }
  const why = input.opened === undefined
    ? `open this link${input.keys ? "; press o to open it in your browser" : ""}`
    : `could not open a browser: ${input.opened.reason}; open this link`;
  return `Studio is ready at ${input.pageUrl}  (${why})`;
}

/** Line 2 and any problem lines under it: the project, how many agents are ready, and each one that is not. */
export function projectLines(project: StudioDevHumanInput["project"], runnable: ReadonlySet<string>): string[] {
  const entries = project.entries;
  if (entries.length === 0) {
    return [`Project ${project.name} · no agents yet · Studio shows what to add (an omega.studio.json listing your agents)`];
  }
  const ready = entries.filter((entry) => entry.body !== undefined && runnable.has(entry.id));
  const count = ready.length === entries.length ? `${plural(ready.length, "agent")} ready` : `${ready.length} of ${plural(entries.length, "agent")} ready`;
  const lines = [`Project ${project.name} · ${count} · Omega`];
  for (const entry of entries) {
    if (entry.loadError !== undefined) lines.push(`  ${problemLine(entry.label, entry.loadError.message, entry.loadError.hint)}`);
    else if (!runnable.has(entry.id)) lines.push(`  ${cannotRunLine(entry.label, entry.kind)}`);
  }
  return lines;
}

/**
 * The Python the project's agents run in, one line for each, and the active environment that a project's own .venv goes before:
 * which one Studio took is the first question when a package is missing.
 */
export function pythonLines(entries: readonly Pick<StudioProject["entries"][number], "runtime">[], root: string, env: Readonly<Record<string, string | undefined>> = process.env): string[] {
  const found = new Map<string, string | null>();
  for (const { runtime } of entries) if (runtime?.language === "python" && runtime.path !== undefined) found.set(runtime.path, runtime.version);
  const active = env.VIRTUAL_ENV || env.CONDA_PREFIX;
  return [...found].map(([program, version]) => {
    const own = program.startsWith(".venv/") || program.startsWith(".venv\\");
    const passed = own && active !== undefined && active !== "" && path.resolve(active) !== path.join(root, ".venv");
    return `Python: ${program}${version === null ? "" : ` (${version})`}${passed ? `. The active environment ${active} is not used, because this folder has a .venv` : ""}`;
  });
}

/** One line for an agent that loaded but that the server cannot run: why, and the fix. */
export function cannotRunLine(label: string, kind: string): string {
  return `${label} can't run here: ${kind === "agent"
    ? "nothing to chat with it on; export app (createOmega) beside it."
    : "its module exports no app (createOmega) to run it with."}`;
}

/** One line for an agent that did not load: what is wrong (its first line) and the fix, when there is one. */
export function problemLine(label: string, message: string, hint: string | null): string {
  const first = message.split("\n")[0]!.trim();
  const said = /[.!?]$/.test(first) ? first : `${first}.`;
  return `${label} did not load: ${said}${hint === null || hint.trim() === "" ? "" : ` ${hint.trim()}`}`;
}

/** Live Omega Studio quickstart guide shown in the terminal start banner. */
export const STUDIO_GUIDE_URL = omegaDocsUrl("components/studio");

/** The terminal start lines (more only when an agent did not load or cannot run). */
export function studioDevHumanLines(input: StudioDevHumanInput): string[] {
  const store = relativeStore(input.root, input.storePath);
  if (input.pageOff === true) return [
    pageOffLine(input.url),
    ...pageOffKeyLines({ fromVariable: input.keyFromVariable, file: input.keyFile, shared: input.keyShared, note: input.keyNote }),
    ...projectLines(input.project, input.runnable),
    ...pythonLines(input.project.entries, input.root),
    `${input.models} · conversations are kept in ${store} on this machine`,
    ...(input.keys ? ["Press q to stop"] : [])
  ];
  return [
    whereLine(input),
    ...(input.platformLine === undefined ? [] : [input.platformLine]),
    ...(input.keyFile === undefined ? [] : [keyFileLine(input.keyFile, input.keyShared)]),
    ...(input.keyNote === undefined ? [] : [input.keyNote]),
    ...(input.keyFromVariable === true ? [keyVariableLine(input.url)] : []),
    ...projectLines(input.project, input.runnable),
    ...pythonLines(input.project.entries, input.root),
    `${input.models} · conversations are kept in ${store} on this machine`,
    `Guide: ${STUDIO_GUIDE_URL} (press ? inside Studio for shortcuts and help)`,
    ...(input.keys ? ["Press o to open Studio, q to stop"] : [])
  ];
}

/**
 * The same for a key that OMEGA_STUDIO_TOKEN gave, and the command that prints a link with it. The link itself is never
 * printed then: omega's output masks the value of a variable that holds a credential, so it would end in "[redacted]".
 */
export function keyVariableLine(url: string): string {
  return `Key: the value of OMEGA_STUDIO_TOKEN (paste it when Studio asks for the Studio key). A link with it: echo "${url}/#t=${studioTokenInShell()}"`;
}

/** The value of OMEGA_STUDIO_TOKEN as a command writes it: PowerShell reads `$NAME` as a variable of its own, which is empty. */
export function studioTokenInShell(): string {
  return process.platform === "win32" ? "$env:OMEGA_STUDIO_TOKEN" : "$OMEGA_STUDIO_TOKEN";
}

/** Where the Studio key is, for a tab that asks for it (the same file the script listing names, dev-print.ts). */
export function keyFileLine(keyFile: string, shared = false): string {
  return `Key: ${keyFile} (${shared ? "" : "only you can read it; "}paste it when Studio asks for the Studio key)`;
}

function relativeStore(root: string, storePath: string): string {
  const relative = path.relative(root, storePath);
  return relative === "" || relative.startsWith("..") || path.isAbsolute(relative) ? storePath : relative.split(path.sep).join("/");
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { pageOffKeyLines, pageOffLine } from "./dev-page-off.js";
