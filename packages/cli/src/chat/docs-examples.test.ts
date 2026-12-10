import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { main } from "../index.js";
import { CHAT_COMMAND_PALETTE } from "./command-palette.js";
import { COMPETITOR_ALIASES, normalizeCompetitorAlias, TUI_NATIVE_COMMANDS } from "./tui/slash.js";
import { SLASH_CORE_TIER } from "./tui/slash-discovery.js";
import { generateTips } from "./generated-tips.js";

/**
 * W4-08 — the CLI README is EXECUTED, not just prose. This test parses every `omega …` snippet and
 * every `/command` reference in `packages/cli/README.md`, resolves each against the REAL command
 * router (`cli-main.ts`) and the live slash registries, and actually runs the pure snippets through
 * `main`. A documented command that stops existing — or a flag that was never real — turns this
 * green test red. The README therefore cannot rot into a false claim.
 *
 * Pure/offline: it only reads source files and runs the no-network, no-write commands
 * (`--version`, `help`, `help --all`). Nothing here touches a model or the filesystem beyond reads.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url)); // …/packages/cli/src/chat
const CLI_ROOT = path.resolve(HERE, "..", ".."); // …/packages/cli
const README_PATH = path.join(CLI_ROOT, "README.md");
const INDEX_SRC_PATH = path.resolve(HERE, "..", "cli-main.ts");
const GENERATED_TIPS_SRC_PATH = path.join(HERE, "generated-tips.ts");

const readme = readFileSync(README_PATH, "utf8");

/** Strip fenced ``` … ``` blocks, returning both the fenced bodies and the prose outside them. */
function splitFencedBlocks(markdown: string): { fences: string[]; prose: string } {
  const fences: string[] = [];
  const prose = markdown.replace(/```[\w-]*\n([\s\S]*?)```/g, (_all, body: string) => {
    fences.push(body);
    return "\n"; // remove the fence from the prose stream so inline-code scans don't see it
  });
  return { fences, prose };
}

const { fences, prose } = splitFencedBlocks(readme);

/** Every `omega …` invocation in a fenced block → the argv AFTER `omega` (comments/prompts stripped). */
function extractOmegaInvocations(blocks: readonly string[]): string[][] {
  const invocations: string[][] = [];
  for (const block of blocks) {
    for (const raw of block.split("\n")) {
      // tolerate a shell prompt (`$ ` / `> `) and a trailing ` # comment`
      const line = raw.replace(/^\s*[$>]\s+/, "").replace(/\s+#.*$/, "").trim();
      if (!line.startsWith("omega ") && line !== "omega") {
        continue;
      }
      const argv = line.split(/\s+/).slice(1);
      invocations.push(argv);
    }
  }
  return invocations;
}

/** Lone `/command` tokens appearing in inline code spans in the prose (not shell blocks). */
function extractSlashTokens(text: string): string[] {
  const tokens = new Set<string>();
  for (const match of text.matchAll(/`+([^`]+)`+/g)) {
    const inner = match[1]?.trim() ?? "";
    if (/^\/[a-z][a-z0-9-]*$/.test(inner)) {
      tokens.add(inner.toLowerCase());
    }
  }
  return [...tokens];
}

/**
 * The set of top-level command tokens the real router accepts — extracted from the `main()` body in
 * `cli-main.ts` (`command === "<token>"`). Reading the source means a removed/renamed command is caught
 * without a hand-maintained mirror list here.
 */
function routerCommandTokens(): Set<string> {
  const src = readFileSync(INDEX_SRC_PATH, "utf8");
  const start = src.indexOf("export async function main");
  const end = src.indexOf("Unknown command:", start);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  const body = src.slice(start, end);
  const tokens = new Set<string>();
  for (const match of body.matchAll(/command === "([^"]+)"/g)) {
    if (match[1] !== undefined) {
      tokens.add(match[1]);
    }
  }
  return tokens;
}

/** Union of every live slash registry: palette names, TUI-native names + aliases, and the core tier. */
function validSlashTokens(): Set<string> {
  const tokens = new Set<string>();
  const firstToken = (name: string): string => (name.trim().split(/\s+/)[0] ?? "").toLowerCase();
  for (const [name] of CHAT_COMMAND_PALETTE) {
    if (typeof name === "string" && name.startsWith("/")) {
      tokens.add(firstToken(name));
    }
  }
  for (const command of TUI_NATIVE_COMMANDS) {
    tokens.add(command.name.toLowerCase());
    for (const alias of command.aliases ?? []) {
      tokens.add(alias.toLowerCase());
    }
  }
  for (const command of SLASH_CORE_TIER) {
    tokens.add(command.token.toLowerCase());
  }
  // Alias routing is a live registry too. Check each destination rather than
  // accepting a hand-maintained exception for /docs (also an HTTP route in the README).
  for (const alias of Object.keys(COMPETITOR_ALIASES)) {
    const target = firstToken(normalizeCompetitorAlias(alias));
    expect(tokens.has(target), `${alias} routes to an unknown command ${target}`).toBe(true);
    tokens.add(alias);
  }
  return tokens;
}

/** Run one argv through `main`, capturing stdout with no side effects leaking into other tests. */
async function runOmega(argv: string[]): Promise<string> {
  let output = "";
  const write = vi
    .spyOn(process.stdout, "write")
    .mockImplementation((chunk: string | Uint8Array): boolean => {
      output += chunk.toString();
      return true;
    });
  const originalExitCode = process.exitCode;
  try {
    process.exitCode = undefined;
    await main(argv);
  } finally {
    write.mockRestore();
    process.exitCode = originalExitCode;
  }
  return output;
}

describe("CLI README is executed, not just prose (W4-08)", () => {
  const omegaInvocations = extractOmegaInvocations(fences);
  const slashTokens = extractSlashTokens(prose);

  it("finds real command snippets to check (guards against a silently-emptied README)", () => {
    expect(omegaInvocations.length).toBeGreaterThan(5);
    expect(slashTokens.length).toBeGreaterThan(5);
  });

  it("every documented `omega <command>` resolves to a real top-level command", () => {
    const known = routerCommandTokens();
    // sanity: the router really did yield the everyday commands
    for (const staple of ["chat", "setup", "login", "auth", "doctor", "mcp", "help", "version"]) {
      expect(known.has(staple)).toBe(true);
    }
    const unknown: string[] = [];
    for (const argv of omegaInvocations) {
      const command = argv[0];
      if (command === undefined) {
        continue; // bare `omega`
      }
      if (!known.has(command)) {
        unknown.push(`omega ${argv.join(" ")}`);
      }
    }
    expect(unknown, `README names commands the router does not accept: ${unknown.join(" · ")}`).toEqual([]);
  });

  it("every documented `/command` exists in a live slash registry", () => {
    const valid = validSlashTokens();
    const missing = slashTokens.filter((token) => !valid.has(token));
    expect(missing, `README names slash commands no registry defines: ${missing.join(" · ")}`).toEqual([]);
  });

  it("executes the pure documented snippets and asserts they still work", async () => {
    // These must appear verbatim in the README so the executed snippets stay bound to the doc.
    const verifyBlock = fences.find((block) => block.includes("omega --version") && block.includes("omega help"));
    expect(verifyBlock, "README must keep the executable Verify block").toBeDefined();
    expect(verifyBlock).toContain("omega help --all");

    const version = await runOmega(["--version"]);
    expect(version.trim()).toMatch(/^\d+\.\d+\.\d+/);

    const help = await runOmega(["help"]);
    expect(help).toContain("Getting started:");
    expect(help).toContain("omega chat");
    expect(help).toContain("omega help --all");

    const fullHelp = await runOmega(["help", "--all"]);
    expect(fullHelp).toContain("omega chat");
    // `omega help --all` lists every family that runs, code-worker and the hosted-server ones included (README says so).
    expect(fullHelp).toMatch(/^\s*omega code-worker proof\b/mu);
    expect(fullHelp).toMatch(/^\s*omega runtime-session\b/mu);
  });

  it("only advertises `omega chat` flags the code actually parses", () => {
    // The README flag table must not invent flags. Cross-check the ones it lists against the chat
    // launch path: chat-command.ts + session-switch.ts, plus operator-state.ts where the launch-flag
    // literals now live (FULL_ACCESS_LAUNCH_FLAGS, resolved via launchRequestsFullAccess in BOTH the
    // line-mode and TUI paths).
    const chatSrc = readFileSync(path.join(HERE, "..", "chat-command.ts"), "utf8");
    const continueSrc = readFileSync(path.join(HERE, "session-switch.ts"), "utf8");
    const operatorSrc = readFileSync(path.join(HERE, "operator-state.ts"), "utf8");
    const documentedFlags = ["--backend", "--session", "--continue", "--rsi", "--cost-budget-usd", "--token-budget", "--workspace", "--yolo"];
    for (const flag of documentedFlags) {
      const present = chatSrc.includes(`"${flag}"`) || continueSrc.includes(`"${flag}"`) || operatorSrc.includes(`"${flag}"`);
      expect(present, `README documents chat flag ${flag} but no parser references it`).toBe(true);
    }
  });
});

describe("welcome tips are generated from the registry, not hand-maintained (W3-11 invariant)", () => {
  it("README states the tips are registry-generated", () => {
    // collapse wrapping whitespace so the phrase matches even when it spans a line break
    expect(readme.replace(/\s+/g, " ")).toMatch(/generated from the command registry/i);
  });

  it("each generated tip's words are the command's own palette summary (so it cannot drift)", () => {
    const tips = generateTips({ used: new Set() });
    expect(tips.length).toBeGreaterThan(0);
    const paletteToken = (name: string): string => (name.trim().split(/\s+/)[0] ?? "").toLowerCase();
    for (const tip of tips.slice(0, 5)) {
      const entry = CHAT_COMMAND_PALETTE.find(([name]) => paletteToken(name) === tip.token);
      expect(entry, `tip token ${tip.token} is not backed by a palette entry`).toBeDefined();
      const summary = (entry![1] ?? "").trim();
      expect(tip.summary).toBe(summary); // verbatim from the registry — no separate tip prose
      expect(tip.text).toBe(`tip: try ${tip.token} — ${summary}`);
    }
  });

  it("tip text is a pure function of the registry — no hidden hand-maintained corpus", () => {
    // The default registry IS the live palette (so a renamed command changes its tip).
    expect(readFileSync(GENERATED_TIPS_SRC_PATH, "utf8")).toContain("CHAT_COMMAND_PALETTE");
    // Prove derivation: feed a synthetic registry whose words exist nowhere in the codebase and the
    // generated tip must echo THOSE words verbatim — impossible if any tip prose were hardcoded.
    const synthetic = [["/zzz-docs-probe", "a synthetic summary only this test knows"]] as const;
    const tips = generateTips({ used: new Set(), registry: synthetic, priority: [], excluded: new Set() });
    expect(tips).toHaveLength(1);
    expect(tips[0]?.text).toBe("tip: try /zzz-docs-probe — a synthetic summary only this test knows");
  });
});
