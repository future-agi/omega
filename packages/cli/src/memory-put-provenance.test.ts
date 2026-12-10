/**
 * GATE-RW-207 / QA-0160 — governed project memory must persist scope AND provenance.
 *
 * The measured failure, reproduced verbatim at pin f58c8374: two `memory put`s succeeded, both
 * records persisted with `scope: workspace`, and then
 *
 *     $ omega memory list --workspace-id qa-proj --provenance
 *     mem_01b1... workspace Production deploys require two approvals
 *         provenance: (none)
 *     mem_d530... workspace Weekly report goes out on Friday morning
 *         provenance: (none)
 *
 * while the JSON records carried no provenance anywhere. The same run also showed
 * `--provenance-source qa` being accepted and silently dropped (exit 0, nothing stored).
 *
 * These cases walk that journey through the real command path and through the persisted store file,
 * so a regression that stops stamping — or that goes back to swallowing the flag — goes red here.
 */

import { readMemoryStoreText } from "./memory-store-reader.test-helper.js";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { readMemoryProvenance, summarizeMemoryProvenance, type JsonObject, type MemoryWriteSource } from "@omega/core";
import { memoryCommand, type MemoryCommandIo } from "./memory-command.js";
import { MEMORY_WRITE_SOURCES, memoryPutProvenance, memoryWriteSourceFromFlag } from "./memory-put-provenance.js";

const WORKSPACE = "qa-proj";
const DEPLOY_RULE = "Production deploys require two approvals";
const REPORT_RULE = "Weekly report goes out on Friday morning";

describe("memory put write provenance (GATE-RW-207)", () => {
  it("persists a provenance header the QA journey's own commands can read back", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-memory-provenance-"));
    const storePath = path.join(tmp, "memory.json");
    try {
      const first = await runMemoryJson([
        "put",
        "--store",
        storePath,
        "--content",
        DEPLOY_RULE,
        "--importance",
        "0.9",
        "--workspace-id",
        WORKSPACE,
        "--agent-id",
        "agent_ops",
        "--json"
      ]);
      await runMemoryJson([
        "put",
        "--store",
        storePath,
        "--content",
        REPORT_RULE,
        "--importance",
        "0.7",
        "--workspace-id",
        WORKSPACE,
        "--json"
      ]);

      // 1. The put receipt itself names where the write came from.
      const written = readMemoryProvenance(first.record as { metadata?: JsonObject });
      expect(written).toBeDefined();
      expect(written?.source).toBe("user");
      expect(written?.note).toBe("omega memory put");
      // The store's write gate screened the put (the default since L08-11), and the header says so.
      expect(written?.gateStatus).toBe("admitted");
      expect(typeof written?.writtenAt).toBe("string");
      // `--agent-id` is the tenant the record belongs to, not the author. The header must not restate
      // it as authorship: a human typed this, and claiming agent_ops wrote it would be the misattribution
      // the provenance header exists to prevent. The record keeps agentId as its own field.
      expect(written?.writerAgentId).toBeUndefined();
      expect((first.record as { agentId?: string }).agentId).toBe("agent_ops");

      // 2. Scope is still bound, and provenance survives the round trip through the store.
      const listed = await runMemoryJson(["list", "--store", storePath, "--workspace-id", WORKSPACE, "--provenance", "--json"]);
      expect(listed.count).toBe(2);
      for (const record of listed.records as Array<{ scope: string; metadata?: JsonObject }>) {
        expect(record.scope).toBe("workspace");
        expect(summarizeMemoryProvenance(record)).not.toBe("provenance: (none)");
        expect(summarizeMemoryProvenance(record)).toContain("source=user");
      }

      // 3. The human rendering the journey actually ran no longer prints "(none)".
      const text = await runMemoryText(["list", "--store", storePath, "--workspace-id", WORKSPACE, "--provenance"]);
      expect(text).not.toContain("provenance: (none)");
      expect(text).toContain("source=user gate=admitted");

      // 4. PERSISTENCE, which is the clause the acceptance names: it is on disk, not just in the receipt.
      const onDisk = JSON.parse(readMemoryStoreText(storePath)) as { records: Array<{ metadata?: JsonObject }> };
      expect(onDisk.records).toHaveLength(2);
      for (const record of onDisk.records) {
        expect(readMemoryProvenance(record)?.source).toBe("user");
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("records an explicit --provenance-source and refuses one it cannot interpret", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-memory-provenance-src-"));
    const storePath = path.join(tmp, "memory.json");
    try {
      const imported = await runMemoryJson([
        "put",
        "--store",
        storePath,
        "--content",
        DEPLOY_RULE,
        "--importance",
        "0.9",
        "--workspace-id",
        WORKSPACE,
        "--provenance-source",
        "import",
        "--provenance-note",
        "migrated from the runbook",
        "--json"
      ]);
      const written = readMemoryProvenance(imported.record as { metadata?: JsonObject });
      expect(written?.source).toBe("import");
      expect(written?.note).toBe("migrated from the runbook");

      // The measured run passed `--provenance-source qa` and got exit 0 with nothing stored.
      await expect(
        runMemoryJson([
          "put",
          "--store",
          storePath,
          "--content",
          REPORT_RULE,
          "--importance",
          "0.7",
          "--workspace-id",
          WORKSPACE,
          "--provenance-source",
          "qa",
          "--json"
        ])
      ).rejects.toThrow(/--provenance-source must be one of/);

      const listed = await runMemoryJson(["list", "--store", storePath, "--workspace-id", WORKSPACE, "--json"]);
      expect(listed.count).toBe(1);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("builds stamp options without inventing attribution the caller did not give", () => {
    // Exactly three fields: the two the caller can state, and the one the CLI knows (whether the gate ran).
    expect(memoryPutProvenance()).toEqual({ source: "user", gateStatus: "admitted", note: "omega memory put" });
    expect(memoryPutProvenance({ ungated: true })).toEqual({ source: "user", gateStatus: "ungated", note: "omega memory put" });

    expect(memoryWriteSourceFromFlag(undefined)).toBe("user");
    expect(memoryWriteSourceFromFlag("society")).toBe("society");
    expect(() => memoryWriteSourceFromFlag("qa")).toThrow(/got qa/);
  });

  it("accepts every source the header understands, so the flag cannot lag behind the union", () => {
    // A `MemoryWriteSource` added upstream fails to compile here until it is listed, which is what
    // stops `--provenance-source` from quietly refusing a source the header would happily store.
    const everySource: Record<MemoryWriteSource, true> = {
      runtime: true,
      learning: true,
      tool: true,
      conversation: true,
      user: true,
      "unified-mind": true,
      import: true,
      society: true,
      unknown: true
    };
    expect([...MEMORY_WRITE_SOURCES].sort()).toEqual(Object.keys(everySource).sort());
    for (const source of Object.keys(everySource) as MemoryWriteSource[]) {
      expect(memoryWriteSourceFromFlag(source)).toBe(source);
    }
  });
});

async function runMemoryJson(args: string[]): Promise<any> {
  return JSON.parse(await runMemoryText(args)) as any;
}

async function runMemoryText(args: string[]): Promise<string> {
  const chunks: string[] = [];
  const io: MemoryCommandIo = {
    stdout: {
      write(chunk: string): void {
        chunks.push(chunk);
      }
    },
    stdin: emptyStdin()
  };
  await memoryCommand(args, io);
  return chunks.join("");
}

async function* emptyStdin(): AsyncIterable<Buffer | string> {
  // No stdin content is needed for these command-path tests.
}
