import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createArtifactFs } from "../artifact/store.js";
import { capOutputTokens, liveOutputCap } from "../../testing/cap-output.js";
import { liveMatrixSummary, probeLiveModelMatrix } from "../../testing/live-matrix.js";
import { createDeliverableRegistry } from "./registry.js";
import { createDeliverableStore } from "./store.js";
import { deckGenerator } from "./deck/generator.js";
import { docGenerator } from "./doc/generator.js";
import { sheetGenerator } from "./sheet/generator.js";
import { evaluateSheet } from "./sheet/formula.js";
import type { SheetSpec } from "./sheet/types.js";
import type { DeckSpec } from "./deck/types.js";
import type { DocSpec } from "./doc/types.js";

/**
 * LIVE: an agent-grade brief becomes a doc, a sheet and a deck on every vendor this machine can reach, and the
 * STORED files validate. Asserted on Omega's side only: the id is the sha256 of the stored spec and re-reads
 * intact, the doc exports Markdown that opens with its title, the sheet's formulas compute with no error cell,
 * and the .pptx is a real zip with one slide part per deck slide.
 *
 *   OMEGA_LIVE_MATRIX=1 OMEGA_LIVE_VENDORS=openai OPENAI_API_KEY=... pnpm --filter @omega/core exec vitest run src/harness-os/deliverables/deliverables.live.test.ts
 */
const matrix = await probeLiveModelMatrix({ requireOptIn: true });
console.info(`[deliverables.live] ${liveMatrixSummary(matrix)}`);

/** Minimal reader for the STORE-method archives our zip writer produces: local headers into a path to bytes map. */
function readStoredZip(bytes: Uint8Array): Map<string, Uint8Array> {
  const buf = Buffer.from(bytes);
  const out = new Map<string, Uint8Array>();
  let i = 0;
  while (i + 4 <= buf.length && buf.readUInt32LE(i) === 0x04034b50) {
    const size = buf.readUInt32LE(i + 18);
    const nameLen = buf.readUInt16LE(i + 26);
    const extraLen = buf.readUInt16LE(i + 28);
    const start = i + 30 + nameLen + extraLen;
    out.set(buf.toString("utf8", i + 30, i + 30 + nameLen), bytes.slice(start, start + size));
    i = start + size;
  }
  return out;
}

// The default Ollama model (qwen2.5:0.5b) cannot write these specs; name a bigger one with OMEGA_LIVE_MODEL_OLLAMA.
const ollamaOptIn = Boolean(process.env.OMEGA_LIVE_MODEL_OLLAMA);

for (const vendor of matrix) {
  describe.skipIf(!vendor.available || (vendor.vendor === "ollama" && !ollamaOptIn))(vendor.title, () => {
    it("writes a doc, a sheet and a deck; the stored files validate", { timeout: 420_000 }, async () => {
      const cap = liveOutputCap(vendor.vendor);
      const raw = vendor.createModel({ maxCalls: 6 });
      const model = cap === undefined ? raw : capOutputTokens(raw, cap);
      const root = mkdtempSync(path.join(os.tmpdir(), "omega-deliv-live-"));
      try {
        const registry = createDeliverableRegistry();
        for (const g of [docGenerator, sheetGenerator, deckGenerator]) registry.register(g as never);
        const store = createDeliverableStore({ artifactFs: createArtifactFs({ root }), registry, gemini: model });

        // OpenRouter's daily credit leaves 256 output tokens: a doc or deck JSON is cut off there (checked: the model
        // is cut mid-block), so on that tier only the smallest deliverable, the sheet, is asked for.
        const tiny = cap !== undefined && cap <= 256;
        // Groq's free tier allows 1,000 output tokens a minute: pace the three generations so each has the minute to itself.
        const pace = async () => { if (vendor.vendor === "groq") await new Promise((r) => setTimeout(r, 65_000)); };
        const doc = tiny ? undefined : await store.create({
          kind: "doc",
          prompt: "A tiny brief on why we ship weekly: a title, one heading and one one-sentence paragraph. Nothing else.",
          options: { docType: "brief", sections: 1 }
        });
        await pace();
        const sheet = await store.create({
          kind: "sheet",
          prompt: "One sheet: columns Product, Price, Qty, Revenue; three product rows; every Revenue cell is a formula like =B2*C2; a final Total row whose Revenue cell is the formula =SUM(D2:D4). Use real spreadsheet formulas starting with =."
        });
        await pace();
        const deck = tiny ? undefined : await store.create({
          kind: "deck",
          prompt: "A 3 slide pitch: title, one problem statement, one closing slide. One short line each.",
          options: { slideCount: 4 }
        });

        for (const made of [doc, sheet, deck]) {
          if (made === undefined) continue;
          expect(made.id).toMatch(/^sha256-[0-9a-f]{64}$/);
          const again = await store.get(made.id);
          expect(again.spec).toEqual(made.spec);
        }

        if (doc !== undefined) {
          expect((doc.spec as DocSpec).blocks.length).toBeGreaterThan(0);
          const md = new TextDecoder().decode((await store.export(doc.id, "md")).bytes);
          expect(md.startsWith("# ")).toBe(true);
        }

        const sheetSpec = sheet.spec as SheetSpec;
        const evaluated = evaluateSheet(sheetSpec.sheets[0]!);
        const cells = evaluated.rows.flat();
        expect(cells.filter((c) => c.error !== undefined)).toEqual([]);
        expect(cells.some((c) => c.formula !== undefined && c.numeric)).toBe(true);
        const xlsx = readStoredZip((await store.export(sheet.id, "xlsx")).bytes);
        const sheetPart = [...xlsx.keys()].find((k) => k.startsWith("xl/worksheets/"));
        expect(sheetPart).toBeDefined();
        expect(Buffer.from(xlsx.get(sheetPart!)!).toString("utf8")).toContain("<f>");

        if (deck !== undefined) {
          const pptx = readStoredZip((await store.export(deck.id, "pptx")).bytes);
          expect(pptx.has("[Content_Types].xml")).toBe(true);
          const slideParts = [...pptx.keys()].filter((k) => /^ppt\/slides\/slide\d+\.xml$/.test(k));
          expect(slideParts).toHaveLength((deck.spec as DeckSpec).slides.length);
        }
        console.info(`[deliverables.live] ${vendor.vendor}: ${raw.calls} call(s)`);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  });
}
