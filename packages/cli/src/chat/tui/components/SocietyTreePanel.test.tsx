import { describe, expect, it } from "vitest";
import { render } from "ink-testing-library";
import { SocietyTreePanel } from "./SocietyTreePanel.js";
import { defaultTuiTheme } from "../theme.js";
import { foldSocietyTree } from "../../../society/fold-tree.js";
import { EMPTY_SOCIETY_TREE } from "../../../society/contract.js";
import { SAMPLE_SOCIETY_RUN } from "../../../society/fixture.js";

describe("SocietyTreePanel (Phase E — pure consumer of the contract)", () => {
  it("renders the agent tree from a RECORDED event stream (no engine present → proves UI⇄agent separation)", () => {
    const tree = foldSocietyTree(SAMPLE_SOCIETY_RUN);
    const frame = render(<SocietyTreePanel theme={defaultTuiTheme} tree={tree} />).lastFrame() ?? "";
    expect(frame).toContain("agents");
    expect(frame).toContain("research the X market"); // root node title
    expect(frame).toContain("research team");          // child node
    expect(frame).toContain("synthesis team");
    expect(frame).toContain("web-scout");              // an agent row
    expect(frame).toContain("writer");
    expect(frame).toContain("✓");                       // completed status glyph
    expect(frame).toMatch(/3 agents/);                 // header org summary
  });

  it("renders NOTHING when there's no decomposition (graceful degance → normal single-agent turn)", () => {
    expect(render(<SocietyTreePanel theme={defaultTuiTheme} tree={EMPTY_SOCIETY_TREE} />).lastFrame() ?? "").toBe("");
  });

  it("shows a running agent with the ⟳ glyph + its latest activity", () => {
    const tree = foldSocietyTree([
      { kind: "plan", nodeId: "root", title: "do a thing" },
      { kind: "agent.start", nodeId: "root", agentId: "scout", label: "scout", task: "searching" },
      { kind: "agent.delta", nodeId: "root", agentId: "scout", text: "looking at 5 sources" },
    ]);
    const frame = render(<SocietyTreePanel theme={defaultTuiTheme} tree={tree} />).lastFrame() ?? "";
    expect(frame).toContain("⟳");
    expect(frame).toContain("looking at 5 sources");
  });
});

describe("SocietyTreePanel — header glyph (S29)", () => {
  it("uses ⧉ agents (not the ▌ speaker gutter)", () => {
    const tree = foldSocietyTree(SAMPLE_SOCIETY_RUN);
    const frame = render(<SocietyTreePanel theme={defaultTuiTheme} tree={tree} />).lastFrame() ?? "";
    expect(frame).toContain("⧉ agents");
    expect(frame).not.toContain("▌"); // the speaker gutter is reserved for you/omega
  });
});
