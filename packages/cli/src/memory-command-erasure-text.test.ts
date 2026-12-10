import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { memoryCommand, type MemoryCommandIo } from "./memory-command.js";

// `omega memory delete --verify` as a tenant: the text line for an id the tenant may not delete. The JSON receipt and
// the exit code are memsec5's (memory-command.test.ts DC-05); only the human line is checked here.
async function run(args: string[]): Promise<{ code: number; text: string }> {
  const chunks: string[] = [];
  const io: MemoryCommandIo = { stdout: { write: (chunk: string) => void chunks.push(chunk) }, stdin: emptyStdin() };
  const code = await memoryCommand(args, io);
  return { code, text: chunks.join("") };
}

async function* emptyStdin(): AsyncIterable<Buffer | string> {
  // No stdin content is needed.
}

describe("memory delete --verify text for an id the tenant may not delete", () => {
  it("prints the same plain line for another tenant's id and an unknown id, with no sha256", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-memory-erasure-text-"));
    const storePath = path.join(tmp, "memory.json");
    try {
      const put = await run(["put", "--store", storePath, "--scope", "user", "--owner-id", "ada", "--org-id", "acme", "--content", "ACME-PRIVATE-FACT", "--importance", "0.7", "--json"]);
      const acmeId = (JSON.parse(put.text) as { record: { id: string } }).record.id;
      const tenant = ["--org-id", "globex", "--owner-id", "ada"];
      const crossed = await run(["delete", acmeId, "--store", storePath, ...tenant, "--verify"]);
      const unknown = await run(["delete", "mem_does_not_exist", "--store", storePath, ...tenant, "--verify"]);
      expect(crossed.code).toBe(unknown.code);
      expect(crossed.text.split(acmeId).join("<id>")).toBe(unknown.text.split("mem_does_not_exist").join("<id>"));
      expect(unknown.text.trim()).toBe("memory mem_does_not_exist NOT erased · this tenant may delete no record with this id, so nothing was erased · this tenant's view cannot verify erasure for this id");
      expect(crossed.text).not.toMatch(/undefined|sha256=|AUDIT RESIDUAL|VERIFY FAILED|ACME-PRIVATE-FACT/);

      const own = await run(["delete", acmeId, "--store", storePath, "--org-id", "acme", "--owner-id", "ada", "--verify"]);
      expect(own.text.trim()).toMatch(new RegExp(`^memory ${acmeId} erased · sha256=[0-9a-f]{12}… · links cascaded=0 · audit redacted=\\d+ · verified ✓$`));
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
