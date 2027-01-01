import { describe, expect, it } from "vitest";
import {
  activeMentionToken,
  completeAgentMentions,
  extractDirectMentions,
  extractDirectSkillMentions,
  unifiedMentionItems,
} from "../../input-completion.js";
import { createMentionFrecencyStore } from "../mention-frecency.js";
import {
  formatUnifiedMentionMenu,
  formatUnifiedMentionRow,
  keyBehindEnter,
  mentionEnterSends,
  mentionEnterWaits,
  mentionMenuAction,
} from "./mention-menu.js";
import type { SlashMenuKey } from "./SlashMenu.js";

const k = (partial: Partial<SlashMenuKey> = {}): SlashMenuKey => ({ ...partial });

describe("mentionMenuAction (pure reducer)", () => {
  it("returns none when there are no candidates", () => {
    expect(mentionMenuAction("", k({ downArrow: true }), 0, 0).kind).toBe("none");
  });

  it("↓ moves down clamped to the last row", () => {
    expect(mentionMenuAction("", k({ downArrow: true }), 0, 3)).toEqual({ kind: "move", index: 1 });
    expect(mentionMenuAction("", k({ downArrow: true }), 2, 3)).toEqual({ kind: "move", index: 2 });
  });

  it("↑ moves up clamped to the first row", () => {
    expect(mentionMenuAction("", k({ upArrow: true }), 2, 3)).toEqual({ kind: "move", index: 1 });
    expect(mentionMenuAction("", k({ upArrow: true }), 0, 3)).toEqual({ kind: "move", index: 0 });
  });

  it("Tab / Enter apply the highlighted row (clamped)", () => {
    expect(mentionMenuAction("", k({ tab: true }), 1, 3)).toEqual({ kind: "apply", index: 1 });
    expect(mentionMenuAction("", k({ return: true }), 9, 3)).toEqual({ kind: "apply", index: 2 });
  });

  it("Esc dismisses", () => {
    expect(mentionMenuAction("", k({ escape: true }), 0, 3).kind).toBe("dismiss");
  });

  it("DOES NOT quick-pick on digits — they are path characters that must fall through to editing", () => {
    // This is the deliberate divergence from slashMenuAction: typing `2` while building `@v2` must type
    // the digit, not select the 2nd row.
    expect(mentionMenuAction("2", k(), 0, 5).kind).toBe("none");
    expect(mentionMenuAction("1", k(), 0, 5).kind).toBe("none");
  });

  it("ordinary letters fall through so the path keeps building (and the menu re-filters)", () => {
    expect(mentionMenuAction("a", k(), 0, 5).kind).toBe("none");
    expect(mentionMenuAction("/", k(), 0, 5).kind).toBe("none");
  });
});

describe("mentionEnterWaits", () => {
  it.each([
    ["the start of a file", "@src/ma", ["@src/main.ts", "@src/map.ts"]],
    ["the start of the only file", "@src/mai", ["@src/main.ts"]],
    ["the start of a skill", "@read", ["@reader"]],
    ["a bare @", "@", ["@app.ts", "@src/"]],
  ])("waits for %s", (_name, token, matches) => {
    expect(mentionEnterWaits(token, matches, false)).toBe(true);
  });

  it.each([
    ["no file at all", "@types/node", []],
    ["a file", "@src/main.ts", ["@src/main.ts", "@src/main.tsx"]],
    ["lines of a file", "@src/main.ts:3-9", ["@src/main.ts:3-9"]],
    ["a folder", "@src", ["@src/"]],
    ["a folder whose name another one starts with", "@src", ["@src-gen/", "@src/"]],
    ["a folder with its slash", "@src/", ["@src/main.ts"]],
    ["a skill in another case", "@Reader", ["@reader"]],
  ])("does not wait for %s", (_name, token, matches) => {
    expect(mentionEnterWaits(token, matches, false)).toBe(false);
  });

  it("waits when an arrow walked the list, unless the list is empty", () => {
    expect(mentionEnterWaits("@src/main.ts", ["@src/main.ts", "@src/main.tsx"], true)).toBe(true);
    expect(mentionEnterWaits("@bob", [], true)).toBe(false);
    // A file that git leaves out is only offered, and nobody has moved to it.
    const offered = Object.assign(["@vendor/MariaDBPlatform.php"], { offers: 0 });
    expect(mentionEnterWaits("@maria", offered, false)).toBe(false);
    expect(mentionEnterWaits("@maria", offered, true)).toBe(true);
  });
});

describe("keyBehindEnter", () => {
  it.each([
    ["Esc", "", { escape: true }, false, "back"],
    ["Ctrl-C", "c", { ctrl: true }, true, "back"],
    ["Backspace", "", { backspace: true }, false, "back"],
    ["Alt+Backspace", "", { backspace: true, meta: true }, false, "back"],
    ["an arrow to the left", "", { leftArrow: true }, false, "back"],
    ["Enter", "", { return: true }, false, "wait"],
    ["Ctrl+Enter", "", { return: true, ctrl: true }, false, "wait"],
    ["an arrow down", "", { downArrow: true }, false, "wait"],
    ["Shift+Enter", "", { return: true, shift: true }, false, "send"],
    ["Tab", "", { tab: true }, false, "send"],
    ["Ctrl-R", "r", { ctrl: true }, true, "send"],
    ["Alt+t", "t", { meta: true }, true, "send"],
    ["text", "and", {}, true, "send"],
  ] as const)("%s", (_name, input, key, typed, does) => {
    expect(keyBehindEnter(input, key, typed)).toBe(does);
  });

  it("an Esc that ends vim INSERT does not take the message back", () => {
    expect(keyBehindEnter("", { escape: true }, false, true)).toBe("send");
    expect(keyBehindEnter("", { backspace: true }, false, true)).toBe("back");
  });
});

describe("mentionEnterSends", () => {
  it("sends when the typed token already IS the highlighted file", () => {
    expect(mentionEnterSends("@README.md", "@README.md")).toBe(true);
  });
  it("applies (does not send) for a prefix, or for a directory, which drills in", () => {
    expect(mentionEnterSends("@READ", "@README.md")).toBe(false);
    expect(mentionEnterSends("@src/", "@src/")).toBe(false);
  });
});

describe("Unified @ picker (skills + agents + frecency files) & fast direct @skill-id parsing", () => {
  it("combines skills, Society agents, and frecency-ranked files with right-aligned badges", () => {
    const now = 1_700_000_000_000;
    const frecency = createMentionFrecencyStore({ memoryOnly: true, now: () => now });
    frecency.record("src/cart.ts", "file", now);
    frecency.record("src/cart.ts", "file", now);
    frecency.record("architect", "agent", now);

    const mention = activeMentionToken("check @")!;
    const items = unifiedMentionItems({
      mention,
      listing: {
        dir: ".",
        entries: [
          { name: "README.md", kind: "file" },
          { name: "src/cart.ts", kind: "file" },
        ],
      },
      skills: ["code-review"],
      agents: ["architect", "researcher"],
      frecencyScore: (candidate) => frecency.score(candidate, now),
    });

    expect(items[0]).toMatchObject({ candidate: "@src/cart.ts", badge: "file" });
    expect(items.find((item) => item.candidate === "@architect")?.badge).toBe("agent");
    expect(items.find((item) => item.candidate === "@code-review")?.badge).toBe("skill");
    // Higher frecency agent ranks ahead of zero-frecency skill/file
    const cartIdx = items.findIndex((item) => item.candidate === "@src/cart.ts");
    const archIdx = items.findIndex((item) => item.candidate === "@architect");
    const readmeIdx = items.findIndex((item) => item.candidate === "@README.md");
    expect(cartIdx).toBeLessThan(archIdx);
    expect(archIdx).toBeLessThan(readmeIdx);

    const formatted = formatUnifiedMentionMenu(items, 56, 0);
    expect(formatted[0]!.line.startsWith("❯ @src/cart.ts")).toBe(true);
    expect(formatted[0]!.line.endsWith("file")).toBe(true);
    expect(formatted[0]!.line.length).toBe(56);

    const skillRow = formatUnifiedMentionRow({ candidate: "@code-review", badge: "skill", why: "signed" }, 50, false);
    expect(skillRow.line.endsWith("skill")).toBe(true);
    expect(skillRow.line.length).toBe(50);
  });

  it("completes @agent tokens and extracts fast-typed @skill-id / @agent-id tokens on submit", () => {
    expect(completeAgentMentions("ask @ar", ["architect", "reviewer"])).toEqual([["@architect"], "@ar"]);
    expect(
      extractDirectSkillMentions("run @code-review, then @Deploy-Check! Ignore foo@code-review.com", [
        "code-review",
        "deploy-check",
        "unused",
      ]),
    ).toEqual(["code-review", "deploy-check"]);

    expect(
      extractDirectMentions("Ask @architect to apply @code-review on src/app.ts", {
        skills: ["code-review"],
        agents: ["architect", "researcher"],
      }),
    ).toEqual({
      skills: ["code-review"],
      agents: ["architect"],
    });
  });
});
