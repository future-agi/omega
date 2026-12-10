import { describe, expect, it } from "vitest";
import { memoryProvenance, TurnMemoryProvenance } from "./memory-provenance.js";

describe("run-scoped memory provenance", () => {
  it("does not clear earlier tools when the model turn changes", () => {
    const provenance = new TurnMemoryProvenance();
    provenance.started("file_read", 0);
    provenance.started("memory_remember", 1);
    expect(provenance.snapshot()).toMatchObject({ turn: 1, turnTools: ["file_read"], contentSources: ["workspace-file"], externalContentInTurn: false });
    provenance.started("mcp_service_lookup", 2);
    provenance.started("memory_remember", 3);
    expect(provenance.snapshot()).toMatchObject({ contentSources: ["external", "workspace-file"], externalContentInTurn: true });
  });

  it("classifies every tool even when the displayed tool list is capped", () => {
    const result = memoryProvenance(1, [...Array.from({ length: 8 }, () => "file_read"), "sandbox_shell"]);
    expect(result).toMatchObject({ contentSources: ["external", "workspace-file"], externalContentInTurn: true });
  });

  it("starts a new run with no source and keeps returned snapshots independent", () => {
    const provenance = new TurnMemoryProvenance();
    provenance.started("memory_remember", 0);
    const first = provenance.snapshot();
    provenance.started("mcp_service_lookup", 1);
    provenance.started("memory_remember", 2);
    expect(first).toMatchObject({ contentSources: ["none"], externalContentInTurn: false });
    expect(provenance.snapshot()).toMatchObject({ externalContentInTurn: true });
    expect(new TurnMemoryProvenance().snapshot()).toMatchObject({ contentSources: ["none"], externalContentInTurn: false });
  });
});
