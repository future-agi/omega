import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FileCapabilityPackMutationJournal, type CapabilityPackJournalAppendInput } from "./capability-packs.js";
import { readCapabilityPackJournalAnchor } from "./capability-pack-journal-anchor.js";

const input: CapabilityPackJournalAppendInput = {
  kind: "install_recorded", installId: "fixture-install", packId: "fixture-pack",
  actor: "fixture-actor", payload: { fixture: true }
};
function isSequence(text: string, sequence: number): boolean {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && "sequence" in value && value.sequence === sequence;
  } catch { return false; }
}

describe("capability mutation journal append boundary", () => {
  for (const unterminated of [false, true]) {
    it(`K01 ${unterminated ? "valid unterminated" : "clean"} journal keeps its next entry and height`, async () => {
      const dir = await mkdtemp(join(tmpdir(), "omega-jsonl-capability-"));
      const file = join(dir, "journal.jsonl");
      try {
        const journal = new FileCapabilityPackMutationJournal(file);
        const first = await journal.append(input);
        const original = await readFile(file, "utf8");
        expect(original === JSON.stringify(first) + "\n", "the clean first append retains the baseline byte representation").toBe(true);
        if (unterminated) await writeFile(file, original.slice(0, -1));
        // This strict journal permits only a valid unterminated final record, not malformed JSON.
        const second = await journal.append({ ...input, kind: "apply_completed" });
        const bytes = await readFile(file, "utf8");
        expect(bytes === original + JSON.stringify(second) + "\n", "the clean append is unchanged and the missing separator alone is restored").toBe(true);
        const lines = bytes.split("\n");
        expect(isSequence(lines[0] ?? "", 1) && isSequence(lines[1] ?? "", 2), "both entries parse as independent lines in a fresh read").toBe(true);
        const reopened = new FileCapabilityPackMutationJournal(file);
        const verified = await reopened.verify();
        expect(verified.ok && verified.entries.length === 2 && second.previousHash === first.hash, "a new journal verifies the acknowledged chain").toBe(true);
        const loaded = await reopened.list();
        expect(loaded[1]?.id === second.id, "public list replays the acknowledged mutation").toBe(true);
        const anchor = await readCapabilityPackJournalAnchor(file);
        expect(anchor.kind === "verified" && anchor.anchor.length === 2, "the existing height commit follows the successful append").toBe(true);
      } finally { await rm(dir, { recursive: true, force: true }); }
    });
  }

  for (const corruption of ['{"interrupted":', '{"unsupported":true}\n', '{"interrupted":\n']) {
    it("K02 malformed or unsupported tails still refuse append without laundering history", async () => {
      const dir = await mkdtemp(join(tmpdir(), "omega-jsonl-capability-corrupt-"));
      const file = join(dir, "journal.jsonl");
      try {
        const journal = new FileCapabilityPackMutationJournal(file);
        await journal.append(input);
        const original = await readFile(file, "utf8");
        const anchorBefore = await readFile(`${file}.anchor`, "utf8");
        await writeFile(file, original + corruption);
        expect(await journal.append(input).then(() => false, () => true), "a malformed retained tail must not be acknowledged as a new mutation").toBe(true);
        expect(await journal.append(input).then(() => false, () => true), "continuation cannot silently repair unexplained journal corruption").toBe(true);
        expect((await readFile(file, "utf8")) === original + corruption, "rejected appends preserve the original evidence bytes").toBe(true);
        expect((await readFile(`${file}.anchor`, "utf8")) === anchorBefore, "rejected appends cannot advance the height commitment").toBe(true);
        const reopened = new FileCapabilityPackMutationJournal(file);
        expect(!(await reopened.verify()).ok, "a fresh verifier still reports the corrupt journal").toBe(true);
        expect(await reopened.list().then(() => false, () => true), "public replay remains fail-closed for corrupted history").toBe(true);
      } finally { await rm(dir, { recursive: true, force: true }); }
    });
  }

  it("K03 a directory target remains an error rather than a successful mutation", async () => {
    const dir = await mkdtemp(join(tmpdir(), "omega-jsonl-capability-file-error-"));
    const file = join(dir, "journal.jsonl");
    try {
      await mkdir(file);
      const journal = new FileCapabilityPackMutationJournal(file);
      expect(await journal.append(input).then(() => false, () => true), "filesystem errors remain visible to the journal caller").toBe(true);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});
