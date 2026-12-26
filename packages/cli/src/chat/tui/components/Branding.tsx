import { memo } from "react";
import { Box, Text } from "ink";
import { homedir } from "node:os";
import type { WithTheme } from "../types.js";
import { firstTaskLines, isDocumentWorkspace, readWorkspaceCensus } from "../../first-task-guide.js";

export interface BrandingProps extends WithTheme {
  readonly model: string;
  readonly branch?: string;
  readonly sandbox: boolean;
  /** Absolute working directory (UXC-4) — the genuinely-missing "where am I" the HUD doesn't show. */
  readonly cwd?: string;
  /** Terminal width. Accepted for layout compatibility; the hero panel currently self-sizes. */
  readonly columns?: number;
  /** Show the one-line discoverability tip under the banner (O4). Default true. */
  readonly tips?: boolean;
  /** Show the "try" quick-start examples that beat the blank-page problem (RAPID-R9). Default true. */
  readonly quickStart?: boolean;
  /** Banner glyph before the wordmark — a `/skin` can rebrand it (T2). Defaults to the canonical `Ω `. */
  readonly mark?: string;
  /** The wordmark — a `/skin` can rebrand it (T2). Defaults to `OMEGA`. */
  readonly wordmark?: string;
  /** True when the Claude subscription route cannot run tools or edit files in the workspace. */
  readonly chatOnly?: boolean;
  /** No AI model is connected: the box says so, and how to connect one, in place of examples nothing can answer. */
  readonly noModel?: boolean;
}

/** The product's one-line identity, shown once at the top of the session (UXC-4). Plain mechanisms, no mythology. */
export const BRANDING_TAGLINE = "plans · runs tools · remembers";
/** Honest identity for a backend that can chat but cannot run tools or edit workspace files. */
export const BRANDING_TAGLINE_CHAT_ONLY = "chat only · this backend can't run tools or edit files";

/** A compact, honest tip line surfacing the highest-value affordances for new operators (O4). */
export const BRANDING_TIP = "/help commands · @ file · ! shell · /model · ⌃J/⌥⏎ newline";

/**
 * Quick-start examples (RAPID-R9) — a designed empty-state affordance the best agent CLIs use to beat the
 * blank-page problem: 2-3 prompts a person would actually type, ordered by universality (plain ask →
 * edit → shell run). Concrete, jargon-free, and naming no file: the project may not have it.
 */
export const BRANDING_TRY: readonly string[] = [
  "explain this repo",
  "find a small bug and fix it",
  "! npm test",
];

/** What the box says in place of the examples while no AI model is connected. */
export const BRANDING_NO_MODEL = "no AI model connected yet — /login connects one (about a minute)";

/** Home → `~`; collapse a very long path to `…/last/two` so the welcome never wraps a giant absolute path. */
export function prettyPath(p: string, home: string = homedir(), platform: NodeJS.Platform = process.platform): string {
  const normalizedPath = platform === "win32" ? p.replaceAll("\\", "/") : p;
  const normalizedHome = platform === "win32" ? home.replaceAll("\\", "/") : home;
  let out = normalizedPath;
  if (normalizedHome.length > 0 && (out === normalizedHome || out.startsWith(normalizedHome + "/"))) {
    out = "~" + out.slice(normalizedHome.length);
  }
  if (out.length > 48) {
    const parts = out.split("/").filter((s) => s.length > 0);
    const tail = parts.slice(-2).join("/");
    out = `…/${tail}`;
  }
  return out;
}

/**
 * The session welcome (UXC-4 + FUT-1): a bordered hero panel — the `Ω OMEGA` mark + identity tagline, the
 * working directory + branch, quick-start examples, and a discoverability tip. Rendered ONCE at the top of
 * the transcript scrollback (it scrolls away as the chat grows), so it can be a real first-impression without
 * crowding the live region. Model/sandbox stay in the always-on bottom HUD.
 */
export const Branding = memo(function Branding({ theme, branch, cwd, columns, tips = true, quickStart: quickStartWanted = true, mark = "Ω ", wordmark = "OMEGA", chatOnly = false, noModel = false }: BrandingProps) {
  const quickStart = quickStartWanted && !chatOnly && !noModel;
  const census = cwd !== undefined ? readWorkspaceCensus(cwd) : undefined;
  const documentWorkspace = isDocumentWorkspace(census);
  const where = [
    ...(cwd !== undefined && cwd.length > 0 ? [prettyPath(cwd)] : []),
    ...(branch !== undefined && branch.length > 0 ? [branch] : [])
  ];
  const compact = columns !== undefined && columns <= 84;
  return (
    // A bordered HERO PANEL (depth + section): a contained first-impression card that GLOWS (copper edge), not a flat line.
    <Box borderStyle="round" borderColor={theme.glow} paddingX={2} paddingY={0} flexDirection="column" backgroundColor={theme.panel}>
      <Box>
        <Text color={theme.highlight} bold>{mark}</Text>
        <Text color={theme.brand} bold>{wordmark}</Text>
        <Text color={theme.muted}>{`   ${chatOnly ? BRANDING_TAGLINE_CHAT_ONLY : BRANDING_TAGLINE}`}</Text>
      </Box>
      {where.length > 0 ? (
        <Box>
          <Text color={theme.accent}>{"▸ "}</Text>
          <Text color={theme.muted}>{where.join(" · ")}</Text>
        </Box>
      ) : null}
      {noModel ? <Text color={theme.accent}>{BRANDING_NO_MODEL}</Text> : null}
      {/* The "try" quick-start: a small labeled section so the empty state reads as a designed product, not a
          blank prompt — ordered by universality (plain ask → edit → shell run). Compact on <=84-col terminals
          so the Ω OMEGA hero stays completely visible on 80x24 screens. */}
      {quickStart && documentWorkspace ? (
        <Box marginTop={0} flexDirection="column">
          <Text color={theme.highlight} bold>{"What do you want done?"}</Text>
          {firstTaskLines(census).map((line) => (
            <Box key={line}>
              <Text color={theme.accent}>{"  ▸ "}</Text>
              <Text color={theme.muted}>{line}</Text>
            </Box>
          ))}
        </Box>
      ) : quickStart ? (
        compact ? (
          <Box marginTop={0}>
            <Text wrap="wrap">
              <Text color={theme.dim}>{"try "}</Text>
              {BRANDING_TRY.map((ex, idx) => (
                <Text key={ex}>
                  {idx > 0 ? <Text color={theme.dim}>{" · "}</Text> : null}
                  <Text color={theme.accent}>{"⌁ "}</Text>
                  <Text color={theme.muted}>{ex}</Text>
                </Text>
              ))}
            </Text>
          </Box>
        ) : (
          <Box marginTop={1} flexDirection="column">
            <Text color={theme.dim}>{"try"}</Text>
            {BRANDING_TRY.map((ex) => (
              <Box key={ex}>
                <Text color={theme.accent}>{"  ⌁ "}</Text>
                <Text color={theme.muted}>{ex}</Text>
              </Box>
            ))}
          </Box>
        )
      ) : null}
      {tips ? (
        <Box marginTop={quickStart && !compact ? 1 : 0}>
          <Text color={theme.dim} dimColor>{BRANDING_TIP}</Text>
        </Box>
      ) : null}
    </Box>
  );
});
