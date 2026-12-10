import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { Canvas } from "./Canvas.js";
import { gnode, graphDoc } from "./map-test-runs.js";

vi.mock("@xyflow/react", async (original) => ({
  ...(await original<typeof import("@xyflow/react")>()), ReactFlow: ({ children }: { children?: ReactNode }) => <div>{children}</div>
}));
vi.mock("../handoffs/HandoffsLayer.js", () => ({ HandoffsLayer: () => <span data-testid="root-handoffs" /> }));

const graph = graphDoc([gnode("parent:agent", "agent", { depth: 1 })], []);
const render = (focusId?: string) => renderToStaticMarkup(
  <Canvas graph={graph} overlay={{ statuses: undefined, taken: new Set(), selectedNodeId: undefined }} theme="light"
    onSelectNode={() => undefined} onXray={() => undefined} fitRequest={0} focusId={focusId} />
);

describe("focused canvas layers", () => {
  it("does not mount root handoff overlays in a child view, while Root still mounts them", () => {
    expect(render()).toContain('data-testid="root-handoffs"');
    expect(render("parent")).not.toContain('data-testid="root-handoffs"');
  });
});
