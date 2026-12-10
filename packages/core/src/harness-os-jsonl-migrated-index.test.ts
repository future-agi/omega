import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createFileDeliverableIndex, type DeliverableIndexEntry } from "./harness-os/deliverables/index-store.js";

const entry: DeliverableIndexEntry = {
  id: `sha256-${"1".repeat(64)}`, kind: "doc", title: "Boundary fixture", ownerAccountId: "fixture-owner",
  meta: { createdAt: "2026-01-01T00:00:00.000Z", sourcePrompt: "Synthetic boundary fixture" }
};
const expected = `${JSON.stringify(entry)}\n`;
function parsesAsEntry(text: string): boolean {
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null && "id" in parsed && parsed.id === entry.id;
  } catch { return false; }
}

describe("deliverable index append boundary", () => {
  for (const shape of ["torn", "complete-unterminated", "clean", "empty"]) {
    it(`D01 ${shape} put remains independently readable after reopen`, async () => {
      const dir = await mkdtemp(join(tmpdir(), "omega-jsonl-index-"));
      const file = join(dir, "index.jsonl");
      const prefix = shape === "torn" ? '{"interrupted":' : shape === "complete-unterminated" ? '{"prior":true}' : shape === "clean" ? '{"prior":true}\n' : "";
      try {
        await writeFile(file, prefix);
        await createFileDeliverableIndex(file).put(entry);
        const bytes = await readFile(file, "utf8");
        const separator = prefix !== "" && !prefix.endsWith("\n") ? "\n" : "";
        expect(bytes === prefix + separator + expected, "only the required separator differs from the baseline serialization").toBe(true);
        expect(parsesAsEntry(bytes.split("\n").slice(-2)[0] ?? ""), "the acknowledged row parses on its own line").toBe(true);
        const reopened = createFileDeliverableIndex(file);
        expect((await reopened.withOwner("fixture-owner", () => reopened.getOwned(entry.id)))?.title === entry.title, "a fresh index retains the acknowledged entry").toBe(true);
        expect(await reopened.canAccess("fixture-owner", entry.id), "the persisted owner retains access after replay").toBe(true);
        expect(!(await reopened.canAccess("fixture-other", entry.id)), "tail separation does not broaden owner authorization").toBe(true);
      } finally { await rm(dir, { recursive: true, force: true }); }
    });
  }

  it("D02 a failed append rejects and the ordered writer can continue after filesystem recovery", async () => {
    const dir = await mkdtemp(join(tmpdir(), "omega-jsonl-index-failure-"));
    const file = join(dir, "index.jsonl");
    try {
      const index = createFileDeliverableIndex(file);
      await index.list(); // Load before replacing the destination with an unwritable file shape.
      await mkdir(file);
      const rejected = await index.put(entry).then(() => false, () => true);
      expect(rejected, "a filesystem write error cannot be acknowledged as a successful put").toBe(true);
      await rm(file, { recursive: true });
      // A retained interrupted-write fragment is injected through real filesystem state, not fs mocks.
      await writeFile(file, '{"interrupted":');
      await index.put(entry);
      const replayed = createFileDeliverableIndex(file);
      expect((await replayed.withOwner("fixture-owner", () => replayed.getOwned(entry.id)))?.id === entry.id, "the acknowledged continuation survives a fresh replay").toBe(true);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});
