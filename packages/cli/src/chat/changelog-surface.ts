/**
 * `/changelog` (W2-16) — render the shipped CHANGELOG.md in-product. The bundle tarball carries
 * CHANGELOG.md next to `omega.mjs` and the source checkout keeps it at `packages/cli/CHANGELOG.md`,
 * so the file is resolved by walking up from the running entry script. Parsing/selection/formatting
 * are pure (Keep-a-Changelog shape: `## [version] - date` entries, `### Section` groups, `-` items);
 * HTML comments (owner-only release notes) never reach the transcript. File reads go through an
 * injectable seam so tests never touch the real install.
 */
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import type { ChatSlashCommand } from "../chat-slash-registry.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";
import {
  formatReleaseProofBlock,
  loadReleaseProofPack,
  releaseVersionMatches,
  verifyReleaseProofPack,
  type ReleaseProofIoSeam,
  type ReleaseProofVerification
} from "./release-proof.js";

const CHANGELOG_PROTOCOL = "omega-chat-changelog/v0";
const CHANGELOG_PROOF_PROTOCOL = "omega-chat-release-proof/v0";

export interface ChangelogSection {
  /** `### Added` → "Added". The empty label groups items that appear before any section heading. */
  readonly label: string;
  readonly items: readonly string[];
}

export interface ChangelogEntry {
  /** `## [Unreleased]` / `## [0.1.0] - 2026-07-04` → "Unreleased" / "0.1.0". */
  readonly version: string;
  readonly date?: string;
  readonly sections: readonly ChangelogSection[];
}

/** Parse Keep-a-Changelog markdown into entries. HTML comments are stripped first. Pure. */
export function parseChangelog(markdown: string): readonly ChangelogEntry[] {
  const withoutComments = markdown.replace(/<!--[\s\S]*?-->/gu, "");
  const entries: Array<{ version: string; date?: string; sections: Array<{ label: string; items: string[] }> }> = [];
  let entry: (typeof entries)[number] | undefined;
  let section: { label: string; items: string[] } | undefined;

  for (const rawLine of withoutComments.split("\n")) {
    const line = rawLine.replace(/\s+$/u, "");
    const heading = /^##\s+(.+)$/u.exec(line);
    if (heading !== null && !line.startsWith("###")) {
      if (!isVersionEntryHeading(heading[1]!)) {
        entry = undefined;
        section = undefined;
        continue;
      }
      const parsedHeading = parseEntryHeading(heading[1]!);
      entry = { version: parsedHeading.version, ...(parsedHeading.date !== undefined ? { date: parsedHeading.date } : {}), sections: [] };
      section = undefined;
      entries.push(entry);
      continue;
    }
    if (entry === undefined) {
      continue; // intro prose above the first entry is not changelog content
    }
    const sectionHeading = /^###\s+(.+)$/u.exec(line);
    if (sectionHeading !== null) {
      section = { label: cleanInline(sectionHeading[1]!), items: [] };
      entry.sections.push(section);
      continue;
    }
    const bullet = /^\s*[-*]\s+(.+)$/u.exec(line);
    if (bullet !== null) {
      if (section === undefined) {
        section = { label: "", items: [] };
        entry.sections.push(section);
      }
      section.items.push(cleanInline(bullet[1]!));
      continue;
    }
    const continuation = line.trim();
    if (continuation.length > 0 && section !== undefined && section.items.length > 0) {
      // wrapped bullet text — fold into the open item
      section.items[section.items.length - 1] = `${section.items[section.items.length - 1]} ${cleanInline(continuation)}`;
    }
  }
  return entries;
}

function isVersionEntryHeading(text: string): boolean {
  const trimmed = text.trim();
  return /^\[[^\]]+\]/u.test(trimmed) || /^unreleased\b/iu.test(trimmed) || /^v?\d+\.\d+/u.test(trimmed);
}

function parseEntryHeading(text: string): { version: string; date?: string } {
  const trimmed = text.trim();
  const parenDate = /^\[?([^\]\s]+)\]?\s+\((\d{4}-\d{2}-\d{2})\)$/u.exec(trimmed);
  if (parenDate !== null) {
    return { version: parenDate[1]!.replace(/^v(?=\d)/iu, ""), date: parenDate[2]! };
  }
  const bracketed = /^\[([^\]]+)\]\s*(?:-\s*(.+))?$/u.exec(trimmed);
  if (bracketed !== null) {
    const date = bracketed[2]?.trim();
    return { version: bracketed[1]!.trim().replace(/^v(?=\d)/iu, ""), ...(date !== undefined && date.length > 0 ? { date } : {}) };
  }
  const plain = /^(\S+)\s*(?:-\s*(.+))?$/u.exec(trimmed);
  if (plain !== null) {
    const date = plain[2]?.trim();
    return { version: plain[1]!.replace(/^v(?=\d)/iu, ""), ...(date !== undefined && date.length > 0 ? { date } : {}) };
  }
  return { version: trimmed };
}

function cleanInline(text: string): string {
  return text.replace(/\*\*/gu, "").replace(/\s+/gu, " ").trim();
}

/** Pick the entries `/changelog [all|<version>]` asked for. Pure. */
export function selectChangelogEntries(
  entries: readonly ChangelogEntry[],
  arg: string | undefined
): { readonly entries: readonly ChangelogEntry[]; readonly requested: string; readonly notFound?: string } {
  const trimmed = arg?.trim() ?? "";
  if (trimmed.length === 0) {
    const latest =
      entries.find(
        (entry) =>
          entry.version.toLowerCase() !== "unreleased" ||
          entry.sections.some((section) => section.items.length > 0),
      ) ?? entries[0];
    return { entries: latest === undefined ? [] : [latest], requested: "latest" };
  }
  if (trimmed.toLowerCase() === "all") {
    return { entries, requested: "all" };
  }
  const wanted = trimmed.replace(/^\[|\]$/gu, "").replace(/^v/iu, "").toLowerCase();
  const match = entries.find((entry) => entry.version.replace(/^v/iu, "").toLowerCase() === wanted);
  if (match === undefined) {
    return { entries: [], requested: trimmed, notFound: trimmed };
  }
  return { entries: [match], requested: match.version };
}

/** Candidate CHANGELOG.md paths, nearest-first, walking up from the running entry script. Pure. */
export function changelogCandidatePaths(entryPath: string | undefined): readonly string[] {
  if (entryPath === undefined || entryPath.length === 0) {
    return [];
  }
  const dir = path.dirname(entryPath);
  return [dir, path.join(dir, ".."), path.join(dir, "..", ".."), path.join(dir, "..", "..", "..")].map((base) =>
    path.normalize(path.join(base, "CHANGELOG.md")),
  );
}

export interface ChangelogIoSeam {
  /** The running entry script; defaults to `process.argv[1]` (realpath-resolved when possible). */
  readonly entryPath?: string;
  /** Read seam: return the file's text, or undefined when it doesn't exist. Defaults to node:fs. */
  readonly readFile?: (file: string) => string | undefined;
}

/** Load the nearest CHANGELOG.md for this install, or undefined when none ships with it. */
export function loadChangelog(seam: ChangelogIoSeam = {}): { readonly path: string; readonly markdown: string } | undefined {
  let entry = seam.entryPath ?? process.argv[1];
  if (entry !== undefined && seam.entryPath === undefined) {
    try {
      entry = realpathSync(entry);
    } catch {
      /* keep the raw path */
    }
  }
  const readFile = seam.readFile ?? defaultReadFile;
  const candidates = changelogCandidatePaths(entry);
  for (const candidate of candidates) {
    const markdown = readFile(candidate);
    if (markdown !== undefined) {
      // In a source checkout, packages/cli/CHANGELOG.md is an old package stub; prefer the repo root CHANGELOG.md when present.
      const isCliPkgStub = /(?:^|[\\/])packages[\\/]cli[\\/]CHANGELOG\.md$/u.test(candidate);
      const repoRootCandidate = candidates.at(-1);
      if (isCliPkgStub && repoRootCandidate !== undefined && repoRootCandidate !== candidate) {
        const rootMarkdown = readFile(repoRootCandidate);
        if (rootMarkdown !== undefined) {
          return { path: repoRootCandidate, markdown: rootMarkdown };
        }
      }
      return { path: candidate, markdown };
    }
  }
  return undefined;
}

function defaultReadFile(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

/** Render entries for the transcript. Pure. */
export function formatChangelogEntries(entries: readonly ChangelogEntry[], source: string): string {
  const lines: string[] = [`changelog — ${source}`];
  for (const entry of entries) {
    lines.push("", `  [${entry.version}]${entry.date !== undefined ? ` — ${entry.date}` : ""}`);
    for (const section of entry.sections) {
      if (section.label.length > 0) {
        lines.push(`    ${section.label}`);
      }
      for (const item of section.items) {
        lines.push(`      • ${item}`);
      }
    }
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Load + offline-verify the shipped release proof pack and match it against the rendered versions.
 * Returns the block/json to attach only when a pack proves one of the versions the user is looking at
 * (so the gate receipts appear under the release they belong to, never floating unattributed). A pack
 * that FAILED verification is still surfaced (as an honest warning) when its version matches. Pure
 * given the injected read seam — tests never touch the real install.
 */
export function resolveReleaseProof(
  seam: ReleaseProofIoSeam,
  versions: readonly string[]
): { readonly block: string; readonly json: Record<string, unknown> } | undefined {
  const loaded = loadReleaseProofPack(seam);
  if (loaded === undefined) {
    return undefined;
  }
  const verification = verifyReleaseProofPack(loaded.bundle);
  if (verification.version === undefined || !versions.some((version) => releaseVersionMatches(version, verification.version))) {
    return undefined;
  }
  return { block: formatReleaseProofBlock(verification), json: releaseProofJson(verification, loaded.path) };
}

function releaseProofJson(verification: ReleaseProofVerification, source: string): Record<string, unknown> {
  return {
    protocol: CHANGELOG_PROOF_PROTOCOL,
    source,
    verified: verification.ok,
    ...(verification.version !== undefined ? { version: verification.version } : {}),
    ...(verification.sealHash !== undefined ? { sealHash: verification.sealHash } : {}),
    gatesPassed: verification.gatesPassed,
    gatesTotal: verification.gatesTotal,
    allGatesPassed: verification.allGatesPassed,
    gates: verification.gates,
    violations: verification.violations
  };
}

function formatMissing(): string {
  return "changelog — no CHANGELOG.md ships next to this install. The source checkout keeps it at packages/cli/CHANGELOG.md.\n";
}

function formatNotFound(requested: string, entries: readonly ChangelogEntry[]): string {
  const available = entries.map((entry) => entry.version).join(" · ");
  return `changelog — no entry for "${requested}"${available.length > 0 ? ` · available: ${available}` : ""}\n`;
}

function formatJsonReceipt(input: {
  readonly status: "ok" | "not-found" | "missing-file";
  readonly source?: string;
  readonly requested: string;
  readonly entries: readonly ChangelogEntry[];
  readonly available: readonly string[];
  readonly releaseProof?: Record<string, unknown>;
}): string {
  return `${JSON.stringify({
    changelog: {
      protocol: CHANGELOG_PROTOCOL,
      status: input.status,
      ...(input.source !== undefined ? { source: input.source } : {}),
      requested: input.requested,
      entries: input.entries,
      available: input.available,
      ...(input.releaseProof !== undefined ? { releaseProof: input.releaseProof } : {}),
      boundary: { modelTurn: false, sentExternally: false, readsSecrets: false },
      next: ["/changelog all", "/changelog --json"]
    }
  })}\n`;
}

export interface ChangelogSlashCommandInput extends ChangelogIoSeam {
  readonly io: ChatCommandIo;
  readonly json: boolean;
}

/** Parse `/changelog [all|<version>] [--json]`. Pure. */
export function parseChangelogArgs(line: string): { readonly arg: string | undefined; readonly json: boolean } {
  const tokens = line.trim().split(/\s+/u).slice(1);
  const json = tokens.includes("--json");
  const arg = tokens.find((token) => token !== "--json");
  return { arg, json };
}

export function createChangelogSlashCommand<Ctx>(input: ChangelogSlashCommandInput): ChatSlashCommand<Ctx> {
  return {
    name: "/changelog",
    aliases: ["/whatsnew"],
    summary: "what changed in this build - /changelog [all|<version>]",
    acceptsArgs: true,
    source: "builtin",
    run: (line) => {
      const parsed = parseChangelogArgs(line);
      const json = input.json || parsed.json;
      const loaded = loadChangelog(input);
      if (loaded === undefined) {
        writeOut(input.io, json ? formatJsonReceipt({ status: "missing-file", requested: parsed.arg ?? "latest", entries: [], available: [] }) : formatMissing());
        return;
      }
      const entries = parseChangelog(loaded.markdown);
      const selection = selectChangelogEntries(entries, parsed.arg);
      const available = entries.map((entry) => entry.version);
      if (selection.notFound !== undefined) {
        writeOut(
          input.io,
          json
            ? formatJsonReceipt({ status: "not-found", source: loaded.path, requested: selection.requested, entries: [], available })
            : formatNotFound(selection.notFound, entries)
        );
        return;
      }
      const proof = resolveReleaseProof(input, selection.entries.map((entry) => entry.version));
      writeOut(
        input.io,
        json
          ? formatJsonReceipt({
              status: "ok",
              source: loaded.path,
              requested: selection.requested,
              entries: selection.entries,
              available,
              ...(proof !== undefined ? { releaseProof: proof.json } : {})
            })
          : `${formatChangelogEntries(selection.entries, loaded.path)}${proof !== undefined ? `\n${proof.block}` : ""}`
      );
    }
  };
}
