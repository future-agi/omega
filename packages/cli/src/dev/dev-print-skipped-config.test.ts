// omega dev on a folder whose langgraph.json it cannot run: "Entries: none" is followed by why and how to fix it.
import { describe, expect, it } from "vitest";
import type { StudioServerHandle } from "@omega/studio";
import { printStudioDevStart } from "./dev-print.js";

function start(project: object): string[] {
  const lines: string[] = [];
  const server = { url: "http://127.0.0.1:4191", pageUrl: "http://127.0.0.1:4191/#t=k", embedOrigins: [], allowedOrigins: [], project,
    retention: { deletedRunIds: [] }, recoveredRunIds: [] } as unknown as StudioServerHandle;
  printStudioDevStart(server, "/tmp/studio.sqlite", (line) => lines.push(line));
  return lines;
}

describe("omega dev start with a skipped langgraph.json", () => {
  it("prints the reason and the fix under the empty entry list", () => {
    const lines = start({ entries: [], skippedConfigs: [{ file: "langgraph.json", reason: "LangGraph execution requires one graph.", fix: "keep one graph per project for now." }] });
    const at = lines.findIndex((line) => line.startsWith("Entries: none"));
    expect(at).toBeGreaterThanOrEqual(0);
    expect(lines[at + 1]).toBe("  langgraph.json was not loaded: LangGraph execution requires one graph. Fix: keep one graph per project for now.");
  });

  it("prints nothing extra when an entry runs", () => {
    const lines = start({ entries: [{ id: "agent", kind: "workflow", body: { fixture: {} } }],
      skippedConfigs: [{ file: "langgraph.json", reason: "r", fix: "f." }] });
    expect(lines.join("\n")).not.toContain("was not loaded");
  });
});
