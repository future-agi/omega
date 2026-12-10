/**
 * @module gates/no-internal-ids
 *
 * Readers never see internal tracker ids or the project's internal vocabulary (spec 0.7, 4.4, 5.3,
 * CR5.10). On every page except generated reference pages:
 *
 *   tracker-id       F, W, WD, TG, MA, DR, DT, PQ, PR, HA, WF, TOOL, MEM, EVAL, SDK, HOST, INT, WB, GATE
 *                    or OMEGA-QA, then `-` or `/`, then digits (`F-114`, `MA-02`, `CLI-WF-07`,
 *                    `OMEGA-QA-023`), anywhere in the
 *                    visible prose, inline code included. The history they carried goes to
 *                    help/changelog; open defects go to help/known-issues, where the id may sit in
 *                    an `<!-- id: F-114 -->` comment.
 *   internal-phrase  "for this page", "checked with a probe", "open owner decision", "Since F-",
 *                    "Phase <n>", "Pillar", "anti-theater", "Reality Kernel", "house model", "RSI",
 *                    "unified mind", and the release-engineering and benchmark vocabulary that reaches
 *                    pages through TSDoc in generated fields tables (which this gate reads like any
 *                    prose): "DEFAULT-OFF", "anti-leak", "psychology-grounded", "confident-wrong",
 *                    "organ sub-agent", "TB2", "PRD <n>", "I<n> invariant", "svadharma", and the
 *                    change-log notes "Additive <date>" that some TSDoc still carries.
 *
 * Both are case-sensitive and read prose only: fences, HTML comments and link destinations are
 * skipped, and the phrases also skip inline code. So `runLocalRsi`, `--rsi`, `examples/rsi` and a
 * link to `cookbook/05-vertex-house-model` pass, while "RSI" or "house model" in a sentence fails.
 */

import { proseLines, stripInlineCode, stripLinkTargets } from "./_page.mjs";

export const TRACKER_ID = /(?<!\w)(?:F|W|WD|TG|MA|DR|DT|PQ|PR|HA|WF|TOOL|MEM|EVAL|SDK|HOST|INT|WB|GATE|OMEGA-QA)[-/]\d+(?!\w)/g;

export const PHRASES = [
  ["for this page", /for this page/g],
  ["checked with a probe", /checked with a probe/g],
  ["open owner decision", /open owner decision/g],
  ["Since F-", /Since F-/g],
  ["Phase <n>", /\bPhase \d/g],
  ["Pillar", /\bPillar\b/g],
  ["anti-theater", /anti-theater/g],
  ["Reality Kernel", /Reality Kernel/g],
  ["house model", /house model/g],
  ["RSI", /(?<![\w-])RSI(?![\w-])/g],
  ["unified mind", /unified mind/g],
  ["DEFAULT-OFF", /DEFAULT-OFF/g],
  ["anti-leak", /anti-leak/g],
  ["psychology-grounded", /psychology-grounded/g],
  ["confident-wrong", /confident-wrong/g],
  ["organ sub-agent", /organ sub-agent/g],
  ["TB2", /(?<![\w-])TB2(?![\w-])/g],
  ["PRD <n>", /\bPRD \d/g],
  ["I<n> invariant", /\bI\d+ invariant/g],
  ["svadharma", /\bsvadharma\b/g],
  ["Additive <date>", /\bAdditive \d{4}-\d{2}-\d{2}/g]
];

export const gate = {
  name: "no-internal-ids",
  description: "no tracker ids or internal vocabulary in rendered text",
  check(context, report) {
    for (const page of context.pages) {
      if (page.generated) continue;
      proseLines(page).forEach((line, index) => {
        if (line === null) return;
        const visible = stripLinkTargets(line);
        for (const match of visible.matchAll(TRACKER_ID)) {
          report(page.file, index, "tracker-id", `internal tracker id \`${match[0]}\` in reader-visible text; move the history to help/changelog or the defect to help/known-issues (the id may stay in an <!-- id: ... --> comment)`, {
            key: match[0]
          });
        }
        const prose = stripInlineCode(visible);
        for (const [label, pattern] of PHRASES) {
          for (const match of prose.matchAll(pattern)) {
            report(page.file, index, "internal-phrase", `internal phrase ${JSON.stringify(match[0])} (${label}) in reader-visible prose; say what the code does now, in user terms (spec 5.1, 5.3)`, {
              key: label
            });
          }
        }
      });
    }
  }
};
