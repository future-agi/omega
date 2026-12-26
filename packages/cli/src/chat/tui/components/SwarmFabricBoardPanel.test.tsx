import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { render } from "ink-testing-library";
import { defaultTuiTheme } from "../theme.js";
import { foldSocietyTree } from "../../../society/fold-tree.js";
import { EMPTY_SOCIETY_TREE } from "../../../society/contract.js";
import { SAMPLE_SOCIETY_RUN } from "../../../society/fixture.js";
import { createHyperscaleRollupProjection } from "../swarm-projection-client.js";
import { SwarmFabricBoardPanel, SwarmFabricWatchOverlay } from "./SwarmFabricBoardPanel.js";

describe("SwarmFabricBoardPanel — pure UI consumer & multi-zoom hyperscale board", () => {
  it("keeps strict UI/engine separation with zero runtime @omega/core imports", () => {
    const panelSrc = readFileSync(new URL("./SwarmFabricBoardPanel.tsx", import.meta.url), "utf8");
    const clientSrc = readFileSync(
      new URL("../swarm-projection-client.ts", import.meta.url),
      "utf8",
    );
    expect(panelSrc).not.toMatch(/from\s+["']@omega\/core["']/u);
    expect(clientSrc).not.toMatch(/from\s+["']@omega\/core["']/u);
  });

  it("renders nothing when given an empty SocietyTree (graceful degradation)", () => {
    const frame =
      render(
        <SwarmFabricBoardPanel theme={defaultTuiTheme} societyTree={EMPTY_SOCIETY_TREE} />,
      ).lastFrame() ?? "";
    expect(frame).toBe("");
  });

  it("elevates Omega's existing SocietyTree into Zoom 0/1/2 with Merkle proof badge", () => {
    const tree = foldSocietyTree(SAMPLE_SOCIETY_RUN);
    const frameZoom1 =
      render(
        <SwarmFabricBoardPanel theme={defaultTuiTheme} societyTree={tree} zoom={1} />,
      ).lastFrame() ?? "";
    expect(frameZoom1).toContain("⧉ swarm");
    expect(frameZoom1).not.toContain("▌");
    expect(frameZoom1).toContain("3 agents");
    expect(frameZoom1).toContain("◆ merkle:");
    expect(frameZoom1).toContain("research the X market");
    expect(frameZoom1).toContain("research team");
    expect(frameZoom1).toContain("synthesis team");

    const frameZoom2 =
      render(
        <SwarmFabricBoardPanel theme={defaultTuiTheme} societyTree={tree} zoom={2} />,
      ).lastFrame() ?? "";
    expect(frameZoom2).toContain("◈ board");
    expect(frameZoom2).toContain("web-scout");
    expect(frameZoom2).toContain("writer");
  });

  it("renders Zoom 0 1-line hyperscale command ribbon for 1,000,000 agents with BigInt micro-USD & Merkle badge", () => {
    const projection = createHyperscaleRollupProjection({ totalAgents: 1_000_000, zoom: 0 });
    const frame =
      render(
        <SwarmFabricBoardPanel theme={defaultTuiTheme} projection={projection} zoom={0} />,
      ).lastFrame() ?? "";
    expect(frame).toContain("⧉ swarm");
    expect(frame).toContain("1M agents");
    expect(frame).toContain("ARM64:480k");
    expect(frame).toContain("Cloud:420k");
    expect(frame).toContain("E2B:80k");
    expect(frame).toContain("Shared:20k");
    expect(frame).toContain("$145.00/$500.00");
    expect(frame).toContain("99.8% proved");
    expect(frame).toContain(`◆ merkle:${projection.ribbon.merkleProof.shortRoot} ✓`);
    expect(frame).not.toContain("▌");
  });

  it("renders Zoom 1 lazy-expanded Org Tree for 1,000,000 nodes bounded strictly to maxRows", () => {
    const projection = createHyperscaleRollupProjection({ totalAgents: 1_000_000, zoom: 1 });
    const frame =
      render(
        <SwarmFabricBoardPanel
          theme={defaultTuiTheme}
          projection={projection}
          zoom={1}
          maxRows={8}
        />,
      ).lastFrame() ?? "";
    expect(frame).toContain("Hyperscale Engineering Fabric");
    expect(frame).toContain("platform-core");
    expect(frame).toContain("more nodes · Enter expands · 0/1/2 zoom");
    // Ribbon + up to 8 org rows + summary line (must never explode to 1M lines)
    expect(frame.trim().split("\n").length).toBeLessThanOrEqual(14);
  });

  it("renders Zoom 2 scoped #seq message board, node/arch worker badges, leases, and Merkle proof footer", () => {
    const projection = createHyperscaleRollupProjection({ totalAgents: 1_000_000, zoom: 2 });
    const frame =
      render(
        <SwarmFabricBoardPanel theme={defaultTuiTheme} projection={projection} zoom={2} />,
      ).lastFrame() ?? "";
    expect(frame).toContain("◈ board · platform-core/squad-1");
    expect(frame).toContain("#1");
    expect(frame).toContain("#3");
    expect(frame).toContain("[VERIFIED PASS]");
    expect(frame).toContain("[done]");
    expect(frame).toContain("[handover]");
    expect(frame).toContain("builder-1");
    expect(frame).toContain("[mac-arm64/arm64@mac-m4-01]");
    expect(frame).toContain("[e2b/x64@e2b-sand-14]");
    expect(frame).toContain("packages/cli/src/chat/tui/**");
    expect(frame).toContain(`◆ merkle:${projection.ribbon.merkleProof.shortRoot}`);
  });

  it("supports interactive SwarmFabricWatchOverlay zoom keys (0/1/2), expansion, and q close", async () => {
    const projection = createHyperscaleRollupProjection({ totalAgents: 10_000, zoom: 1 });
    const onClose = vi.fn();
    const instance = render(
      <SwarmFabricWatchOverlay
        theme={defaultTuiTheme}
        projection={projection}
        initialZoom={1}
        onClose={onClose}
      />,
    );
    expect(instance.lastFrame() ?? "").toContain("⧉ swarm watch · zoom 1");

    instance.stdin.write("2");
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(instance.lastFrame() ?? "").toContain("⧉ swarm watch · zoom 2");
    expect(instance.lastFrame() ?? "").toContain("◈ board");

    instance.stdin.write("0");
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(instance.lastFrame() ?? "").toContain("⧉ swarm watch · zoom 0");

    instance.stdin.write("q");
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(onClose).toHaveBeenCalledTimes(1);
    instance.unmount();
  });
});
