import { describe, expect, it } from "vitest";
import { cellWidth } from "../cell-width.js";
import { renderMermaidDiagram } from "./mermaid-render.js";

describe("renderMermaidDiagram (pure-TS BMP terminal renderer)", () => {
  it("renders flowchart LR horizontally within width with BMP box glyphs", () => {
    const res = renderMermaidDiagram(
      ["flowchart LR", "  A[Client] -->|HTTP| B[Gateway]", "  B --> C[Worker]"],
      80,
    );
    expect(res).not.toBeNull();
    expect(res!.kind).toBe("flowchart LR");
    const joined = res!.lines.join("\n");
    expect(joined).toContain("Client");
    expect(joined).toContain("Gateway");
    expect(joined).toContain("Worker");
    expect(joined).toContain("┌");
    expect(joined).toContain("►");
    for (const line of res!.lines) expect(cellWidth(line)).toBeLessThanOrEqual(80);
  });

  it("renders flowchart TD vertically with downward arrows", () => {
    const res = renderMermaidDiagram(
      "flowchart TD\n  A[Start] --> B[Validate]\n  B -->|ok| C[Persist]",
      60,
    );
    expect(res).not.toBeNull();
    expect(res!.kind).toBe("flowchart TD");
    const joined = res!.lines.join("\n");
    expect(joined).toContain("Start");
    expect(joined).toContain("Validate");
    expect(joined).toContain("Persist");
    expect(joined).toContain("▼");
    for (const line of res!.lines) expect(cellWidth(line)).toBeLessThanOrEqual(60);
  });

  it("renders sequenceDiagram with lifelines and directional arrows", () => {
    const res = renderMermaidDiagram(
      [
        "sequenceDiagram",
        "  participant U as User",
        "  participant A as Agent",
        "  U->>A: Send prompt",
        "  A-->>U: Stream answer",
      ],
      80,
    );
    expect(res).not.toBeNull();
    expect(res!.kind).toBe("sequence");
    const joined = res!.lines.join("\n");
    expect(joined).toContain("User");
    expect(joined).toContain("Agent");
    expect(joined).toContain("Send prompt");
    expect(joined).toContain("Stream answer");
    expect(joined).toContain("►");
    expect(joined).toContain("◄");
    for (const line of res!.lines) expect(cellWidth(line)).toBeLessThanOrEqual(80);
  });

  it("renders stateDiagram-v2 with start/end markers", () => {
    const res = renderMermaidDiagram(
      ["stateDiagram-v2", "  [*] --> Idle", "  Idle --> Running: submit", "  Running --> [*]"],
      60,
    );
    expect(res).not.toBeNull();
    expect(res!.kind).toBe("state");
    const joined = res!.lines.join("\n");
    expect(joined).toContain("● Start");
    expect(joined).toContain("Idle");
    expect(joined).toContain("Running");
    expect(joined).toContain("◎ End");
    for (const line of res!.lines) expect(cellWidth(line)).toBeLessThanOrEqual(60);
  });

  it("returns null gracefully for unsupported diagram types or ultra-narrow widths", () => {
    expect(renderMermaidDiagram('pie title Pets\n  "Dogs" : 386', 80)).toBeNull();
    expect(renderMermaidDiagram("flowchart LR\n  A --> B", 12)).toBeNull();
    expect(renderMermaidDiagram("", 80)).toBeNull();
  });
});
