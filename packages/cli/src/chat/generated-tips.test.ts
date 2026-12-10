import { describe, expect, it } from "vitest";
import {
  GENERATED_TIP_EXCLUDED_TOKENS,
  generateTips,
  pickRotatingTip,
  renderTipLine,
  rotatingWelcomeTip,
  slashCommandToken,
  usedCommandTokens,
} from "./generated-tips.js";
import { CHAT_COMMAND_PALETTE } from "./command-palette.js";
import { SLASH_CORE_TIER } from "./tui/slash-discovery.js";

// A tiny deterministic registry so ranking assertions don't couple to the live palette's exact contents.
// `/help` is core-tier (always advertised elsewhere → dropped); `/release` is excluded; the rest are
// tip-worthy. `/review` and `/run` are priority commands; `/image` has no priority entry.
const REGISTRY: ReadonlyArray<readonly [string, string]> = [
  ["/image <path>", "attach an image"],
  ["/run <command>", "run a governed shell command"],
  ["/review", "code-review a diff"],
  ["/help", "show this command palette"],
  ["/release", "ship checklist and release status"],
  ["/theme", "set terminal theme mode"],
  ["/mention <path...>", "pin a workspace file as read-only context"],
];

describe("slashCommandToken", () => {
  it("extracts the leading command token, lowercased", () => {
    expect(slashCommandToken("/Undo")).toBe("/undo");
    expect(slashCommandToken("/mention src/a.ts")).toBe("/mention");
  });
  it("returns undefined for non-command lines", () => {
    expect(slashCommandToken("build a feature")).toBeUndefined();
    expect(slashCommandToken("!npm test")).toBeUndefined();
    expect(slashCommandToken("/")).toBeUndefined();
    expect(slashCommandToken("/path/to/file")).toBeUndefined(); // a shell-ish arg, not a command
  });
});

describe("usedCommandTokens", () => {
  it("collects every slash token the user submitted", () => {
    const used = usedCommandTokens(["explain repo", "/undo", "/DIFF --staged", "/undo again? no"]);
    expect([...used].sort()).toEqual(["/diff", "/undo"]);
  });
});

describe("generateTips", () => {
  it("drops used, core-tier, and excluded commands; keeps the rest", () => {
    const tips = generateTips({ used: new Set(["/run"]), registry: REGISTRY });
    const tokens = tips.map((t) => t.token);
    expect(tokens).not.toContain("/run"); // already used
    expect(tokens).not.toContain("/help"); // core tier (advertised elsewhere)
    expect(tokens).not.toContain("/release"); // excluded
    expect(tokens).toEqual(expect.arrayContaining(["/review", "/theme", "/mention", "/image"]));
  });

  it("ranks priority commands first, then registry order", () => {
    const tips = generateTips({ used: new Set(), registry: REGISTRY });
    // /review outranks /run in GENERATED_TIP_PRIORITY, and both outrank the unprioritized commands.
    // Priority order: /review(0) < /run(1) < /mention(5) < /theme(9) < /image(none).
    expect(tips.map((t) => t.token)).toEqual(["/review", "/run", "/mention", "/theme", "/image"]);
  });

  it("uses the registry summary verbatim so the copy can't rot", () => {
    const tips = generateTips({ used: new Set(), registry: REGISTRY });
    const review = tips.find((t) => t.token === "/review");
    expect(review?.text).toBe("tip: try /review — code-review a diff");
    expect(renderTipLine("/x", "does x")).toBe("tip: try /x — does x");
  });

  it("returns nothing once every tip-worthy command is used", () => {
    const used = new Set(REGISTRY.map(([n]) => n.split(/\s+/)[0]!.toLowerCase()));
    expect(generateTips({ used, registry: REGISTRY })).toHaveLength(0);
  });
});

describe("pickRotatingTip", () => {
  const tips = generateTips({ used: new Set(), registry: REGISTRY });
  it("rotates deterministically by seed", () => {
    expect(pickRotatingTip(tips, 0)?.token).toBe(tips[0]?.token);
    expect(pickRotatingTip(tips, 1)?.token).toBe(tips[1]?.token);
    expect(pickRotatingTip(tips, tips.length)?.token).toBe(tips[0]?.token); // wraps
  });
  it("tolerates negative / non-finite seeds", () => {
    expect(pickRotatingTip(tips, -3)).toBeDefined();
    expect(pickRotatingTip(tips, Number.NaN)?.token).toBe(tips[0]?.token);
  });
  it("returns undefined for an empty list", () => {
    expect(pickRotatingTip([], 0)).toBeUndefined();
  });
});

describe("rotatingWelcomeTip", () => {
  it("picks a never-used command line from the history + seed", () => {
    const line = rotatingWelcomeTip({ historyLines: ["/review", "/run"], seed: 0, registry: REGISTRY });
    // /review + /run are used, so the next-highest-priority remaining command (/mention) is surfaced.
    expect(line).toBe("tip: try /mention — pin a workspace file as read-only context");
  });
  it("returns undefined when nothing tip-worthy remains", () => {
    const used = REGISTRY.map(([n]) => n.split(/\s+/)[0]!);
    expect(rotatingWelcomeTip({ historyLines: used, seed: 0, registry: REGISTRY })).toBeUndefined();
  });
});

describe("against the live palette", () => {
  it("never surfaces a core-tier or excluded command for a brand-new user", () => {
    const tips = generateTips({ used: new Set() });
    const tokens = new Set(tips.map((t) => t.token));
    for (const command of SLASH_CORE_TIER) {
      expect(tokens.has(command.token)).toBe(false);
    }
    for (const excluded of GENERATED_TIP_EXCLUDED_TOKENS) {
      expect(tokens.has(excluded)).toBe(false);
    }
    // The registry has enough everyday commands that a new user always gets a tip.
    expect(tips.length).toBeGreaterThan(5);
  });
  it("every generated tip references a real palette command + its summary", () => {
    const byToken = new Map(
      CHAT_COMMAND_PALETTE.map(([n, s]) => [n.split(/\s+/)[0]!.toLowerCase(), s]),
    );
    for (const tip of generateTips({ used: new Set() })) {
      expect(byToken.get(tip.token)).toBe(tip.summary);
      expect(tip.text).toContain(tip.token);
      expect(tip.text).toContain(tip.summary);
    }
  });
});
