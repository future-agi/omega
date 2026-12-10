import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { parseUsageLine, parseFlagTable } from "../../../../scripts/reference/cli/parse-usage.mjs";
import { OMEGA_AGENTS_HELP, runOmegaAgentsCli } from "./cli.js";
import { memoryListLine } from "./memory-list.js";
import { agentOutputWidth, wrapAgentText } from "./terminal-layout.js";

const descriptor = Object.getOwnPropertyDescriptor(process.stdout, "columns");
afterEach(() => {
  vi.restoreAllMocks();
  if (descriptor) Object.defineProperty(process.stdout, "columns", descriptor);
  else Reflect.deleteProperty(process.stdout, "columns");
});
const columns = (value: unknown) => Object.defineProperty(process.stdout, "columns", { configurable: true, value });
async function help(args: readonly string[]) {
  let stdout = "", stderr = "";
  const out = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => { stdout += String(chunk); return true; });
  const err = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => { stderr += String(chunk); return true; });
  try { return { code: await runOmegaAgentsCli(args), stdout, stderr }; }
  finally { out.mockRestore(); err.mockRestore(); }
}

// All help routes: no args, either help switch, and each contextual ordering.
const forms = [[], ["--help"], ["-h"], ["run", "--help"], ["run", "-h"],
  ["memory", "--help"], ["memory", "-h"], ["memory", "list", "--help"], ["memory", "list", "-h"],
  ["purge", "--help"], ["purge", "-h"], ["unknown", "--help"]];
function unwrapped(command: string | undefined): string {
  const memory = OMEGA_AGENTS_HELP.indexOf("Memory inspection (read-only):");
  const purge = OMEGA_AGENTS_HELP.indexOf("Purge:");
  const footer = OMEGA_AGENTS_HELP.indexOf("Exit codes:");
  const run = OMEGA_AGENTS_HELP.slice(0, memory);
  const memoryHelp = OMEGA_AGENTS_HELP.slice(memory, purge);
  const purgeHelp = OMEGA_AGENTS_HELP.slice(purge, footer);
  const ending = OMEGA_AGENTS_HELP.slice(footer);
  return command === "memory" ? memoryHelp + run + purgeHelp + ending
    : command === "purge" ? purgeHelp + run + memoryHelp + ending : OMEGA_AGENTS_HELP;
}

// Frozen layout oracle from the task base; independent of the production helper.
// Width selection is tested separately. Body byte-copied from terminal-layout.ts.
const cellWidth = (value: string) => value.codePointAt(0)! > 0xff ? 2 : 1;
function pinnedWrap(text: string, width: number): string {
  return text.split("\n").flatMap((line) => {
    if (!line.trim()) return [""];
    const originalIndent = line.match(/^ */u)![0].length;
    const firstIndent = Math.min(originalIndent, Math.floor(width / 2));
    const continuation = originalIndent ? firstIndent : line.startsWith("--") ? Math.min(24, Math.floor(width / 2)) : line.startsWith("Usage:") ? 7 : 2;
    const output: string[] = [];
    const points = Array.from(line.trimStart());
    let start = 0, indent = firstIndent;
    while (start < points.length) {
      let end = start, used = 0, space = -1;
      while (end < points.length && used + cellWidth(points[end]!) <= width - indent) {
        if (points[end] === " ") space = end;
        used += cellWidth(points[end++]!);
      }
      const cut = end === points.length ? end : space > start ? space : end;
      output.push(" ".repeat(indent) + points.slice(start, cut).join("").trimEnd());
      start = cut;
      while (points[start] === " ") start++;
      indent = continuation;
    }
    return output;
  }).join("\n");
}

const authored: { flags?: Record<string, unknown>; subcommandFlags?: Record<string, Record<string, unknown>> } =
  JSON.parse(readFileSync(new URL("../../../../scripts/docs/cli-reference-docs/agents.json", import.meta.url), "utf8"));
const heads = ["omega-agents", "omega agents"];
const layoutInputs = ["", "   ", "\n\n", "  leading and trailing  \n\tindented\n", "unbroken".repeat(40),
  "界".repeat(90), "--fixture " + "word ".repeat(90), "Usage: " + "argument ".repeat(60), OMEGA_AGENTS_HELP];
const note = { id: "ki06-note", createdAt: "2026-01-01T00:00:00.000Z", metadata: {},
  content: "Inspect the workspace before proceeding. ".repeat(4) };
const noteParts = [note.content.slice(0, 80), `[… ${note.content.length - 80} chars elided (${note.id}) …]`,
  `${note.id}  ${note.createdAt}  sources: -`];

it("KI06-01", async () => {
  Reflect.deleteProperty(process.stdout, "columns");
  for (const args of forms) {
    const result = await help(args);
    expect(result.code === 0 && result.stderr === "", "case KI06-01 help succeeds silently").toBe(true);
    expect(result.stdout === unwrapped(args[0]), "case KI06-01 help bytes retained").toBe(true);
    const lines = result.stdout.split("\n");
    const usageLines = unwrapped(args[0]).split("\n").filter((line) => /^(?:Usage: |\s*omega(?:-agents| agents) )/u.test(line));
    expect(usageLines.every((line) => lines.includes(line)), "case KI06-01 usage lines intact").toBe(true);
    expect(lines.some((line) => line.startsWith("Usage:") && line.includes("[--session <id>]")), "case KI06-01 run session on usage line").toBe(true);
  }
});

it("KI06-02", async () => {
  columns(undefined);
  for (const args of forms) {
    const lines = (await help(args)).stdout.split("\n");
    const parsed = lines.map((line) => parseUsageLine(line, heads)).filter(Boolean);
    const flagIn = (entry: { flags: Array<{ name: string; aliases: string[] }> }, key: string) =>
      entry.flags.some((flag) => flag.name === key || flag.aliases.includes(key));
    const scoped = Object.entries(authored.subcommandFlags ?? {}).every(([scope, flags]) => Object.keys(flags).every((key) =>
      parsed.some((entry) => scope.split(" ").every((word, index) => entry.chain[index]?.includes(word)) && flagIn(entry, key))));
    const table = parseFlagTable(lines);
    const global = Object.keys(authored.flags ?? {}).every((key) => parsed.some((entry) => flagIn(entry, key))
      || table.entries.some((entry: { name: string }) => entry.name === key));
    expect(scoped && global, "case KI06-02 authored flags resolve through extractor parser").toBe(true);
    expect(parsed.filter((entry) => entry.chain[0]?.includes("run")).every((entry) =>
      entry.flags.some((flag: { name: string; value?: string }) => flag.name === "--workspace" && flag.value === "<directory>")),
    "case KI06-02 workspace value retained").toBe(true);
  }
});

it("KI06-03", () => {
  for (const width of [undefined, null, 0, 15, -1, 50.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "80"]) {
    columns(width);
    expect(agentOutputWidth() === Infinity, "case KI06-03 absent valid width is unbounded").toBe(true);
    expect(layoutInputs.every((text) => wrapAgentText(text) === text), "case KI06-03 arbitrary output bytes retained").toBe(true);
    expect(memoryListLine(note) === noteParts.join("\n"), "case KI06-03 memory layout remains unreflowed").toBe(true);
  }
});

it("KI06-04", async () => {
  for (const width of [16, 50, 60, 80, 240, 400, Number.MAX_SAFE_INTEGER]) {
    columns(width);
    const bounded = Math.min(width, 240);
    expect(agentOutputWidth() === bounded, "case KI06-04 reported width retains baseline bound").toBe(true);
    expect(layoutInputs.every((text) => wrapAgentText(text) === pinnedWrap(text, bounded)), "case KI06-04 layout matches pinned baseline").toBe(true);
    for (const args of forms) {
      const result = await help(args);
      expect(result.stdout === pinnedWrap(unwrapped(args[0]), bounded), "case KI06-04 help matches pinned baseline").toBe(true);
    }
    expect(memoryListLine(note) === noteParts.map((part) => pinnedWrap(part, bounded)).join("\n"), "case KI06-04 memory matches pinned baseline").toBe(true);
  }
});
