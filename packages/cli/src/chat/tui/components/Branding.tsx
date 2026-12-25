import { memo } from "react";
import { Box, Text } from "ink";
import { homedir } from "node:os";
import type { WithTheme } from "../types.js";

export interface BrandingProps extends WithTheme {
  readonly model: string;
  readonly branch?: string;
  readonly sandbox: boolean;
  /** Absolute working directory (UXC-4) — the genuinely-missing "where am I" the HUD doesn't show. */
  readonly cwd?: string;
  /** Terminal width. Accepted for layout compatibility; the hero panel currently self-sizes. */
  readonly columns?: number;
  /** Show the "try" quick-start examples that beat the blank-page problem (RAPID-R9). Default true. */
  readonly quickStart?: boolean;
  /** Banner glyph before the wordmark — a `/skin` can rebrand it (T2). Defaults to the canonical `Ω `. */
  readonly mark?: string;
  /** The wordmark — a `/skin` can rebrand it (T2). Defaults to `OMEGA`. */
  readonly wordmark?: string;
  /** True when the Claude subscription route cannot run tools or edit files in the workspace. */
  readonly chatOnly?: boolean;
}

/** Honest identity for a backend that can chat but cannot run tools or edit workspace files. */
export const BRANDING_TAGLINE_CHAT_ONLY = "chat only · this backend can't run tools or edit files";

/**
 * Quick-start examples (RAPID-R9) — a designed empty-state affordance the best agent CLIs use to beat the
 * blank-page problem: 2-3 prompts a person would actually type, ordered by universality (plain ask →
 * file-scoped edit → shell run). Concrete, runnable, jargon-free.
 */
export const BRANDING_TRY: readonly string[] = [
  "explain this repo",
  "@api.ts add a retry wrapper",
  "! npm test",
];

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
 * The welcome of a person's very first start (UXC-4 + FUT-1): a bordered panel — the `Ω OMEGA` mark, the working
 * directory + branch, and quick-start examples. Rendered ONCE at the top of the transcript scrollback. Later starts have
 * none: the row under the input names the folder, the branch and the model, and the keys stand there too.
 */
export const Branding = memo(function Branding({ theme, branch, cwd, columns, quickStart: quickStartWanted = true, mark = "Ω ", wordmark = "OMEGA", chatOnly = false }: BrandingProps) {
  const quickStart = quickStartWanted && !chatOnly;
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
        {chatOnly ? <Text color={theme.muted}>{`   ${BRANDING_TAGLINE_CHAT_ONLY}`}</Text> : null}
      </Box>
      {where.length > 0 ? (
        <Box>
          <Text color={theme.accent}>{"▸ "}</Text>
          <Text color={theme.muted}>{where.join(" · ")}</Text>
        </Box>
      ) : null}
      {/* The "try" quick-start: a small labeled section so the empty state reads as a designed product, not a
          blank prompt — ordered by universality (plain ask → file edit → shell run). Compact on <=84-col terminals
          so the Ω OMEGA hero stays completely visible on 80x24 screens. */}
      {quickStart ? (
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
    </Box>
  );
});
