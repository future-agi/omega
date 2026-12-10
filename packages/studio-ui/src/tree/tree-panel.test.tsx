// A task's Evidence and Attempts tabs (W13 round 1): a certificate whose evidence was too long for its event says so,
// with its length and where the whole evidence is; it never reads as a check that gave no evidence. Hand-written
// events folded by the protocol's fold (deterministic).
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { foldStudioTree, STUDIO_TREE_PROTOCOL, type StudioTreeEvent, type StudioTreeNodeSnapshot } from "@omega/studio-protocol/client";
import type { PanelTab } from "../router/routes.js";
import { TreePanel } from "./TreePanel.js";
import { evidenceLeftOutWords } from "./tree-words.js";

const root: StudioTreeNodeSnapshot = { id: "n1", parentId: null, depth: 0, goal: "Check the release notes", status: "solving", attempts: 1, assignee: null };
const base = { protocol: STUDIO_TREE_PROTOCOL, tree: "t1", detail: null, certificateKind: "formal", changes: [] } as const;
const EVENTS: StudioTreeEvent[] = [
  { ...base, seq: 1, kind: "certify", node: root, verdict: "fail", evidence: "The breaking change is missing." },
  { ...base, seq: 2, kind: "certify", node: { ...root, attempts: 2 }, verdict: "pass", evidence: null, evidenceLeftOut: 12_034 }
];

const panel = (tab: PanelTab) => renderToStaticMarkup(
  <TreePanel nodeId="n1" fold={foldStudioTree(EVENTS)} position={2} tab={tab} selectTab={() => undefined} close={() => undefined} />
);

describe("the task panel's evidence (hand-written events, deterministic)", () => {
  it("says a left-out evidence's length and where it is whole, on the Evidence tab and on its attempt", () => {
    const words = evidenceLeftOutWords(12_034);
    expect(words).toBe("This evidence is 12,034 characters, too long for the live tree. The tree step's output has all of it.");
    const evidence = panel("evidence");
    expect(evidence).toContain('data-testid="tree-evidence-left-out"');
    expect(evidence).toContain(words.replace(/'/g, "&#x27;"));
    expect(evidence).not.toContain("The check gave no evidence.");
    const attempts = panel("attempts");
    expect(attempts).toContain("The breaking change is missing.");
    expect(attempts).toContain(words.replace(/'/g, "&#x27;"));
  });
});
