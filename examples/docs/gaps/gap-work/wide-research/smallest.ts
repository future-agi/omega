// Orchestration "Wide research", smallest working example: run one worker per item, at most two at
// a time. A worker that throws fails its own item; the sweep still finishes and keeps the order.
import { runWideResearch } from "@omega/core";

const PRICES: Record<string, number> = { "lamp-01": 40, "desk-02": 180, "sofa-04": 950 };

export async function main() {
  const report = await runWideResearch({
    items: ["lamp-01", "desk-02", "chair-03", "sofa-04"],
    concurrency: 2, // (1)
    worker: async (sku) => { // (2)
      const price = PRICES[sku];
      if (price === undefined) throw new Error(`no price for ${sku}`);
      return { sku, price };
    },
    onItemDone: (item) => console.log(`done ${item.item}: ${item.ok ? "ok" : item.error}`) // (3)
  });

  console.log(`total ${report.total}, succeeded ${report.succeeded}, failed ${report.failed}`);
  for (const result of report.results) { // (4)
    console.log(`${result.index} ${result.item}: ${result.ok ? result.output?.price : "failed"}`);
  }
  return report;
}

if (process.argv[1] === import.meta.filename) await main();
