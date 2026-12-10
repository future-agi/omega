import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VersionedFileForgedToolStore, makeForgedToolRecord, type ForgedTest } from "@omega/core";

const V1 = "function ratio(input) { return { ratio: input.part / input.whole }; }";
const V2 = "function ratio(input) { if (!input.whole) throw new Error('0'); return { ratio: input.part / input.whole }; }";
const QUARTER: ForgedTest = { name: "1 of 4", input: { part: 1, whole: 4 }, assertion: "equals", expected: { ratio: 0.25 } };

export async function main() {
  const dir = await mkdtemp(join(tmpdir(), "omega-upgrade-rollback-"));
  try {
    const store = new VersionedFileForgedToolStore(join(dir, "tools.json"));
    store.save([makeForgedToolRecord({ name: "ratio", description: "v1", code: V1, tests: [QUARTER] })]);
    store.save([makeForgedToolRecord({ name: "ratio", description: "v2", code: V2, tests: [QUARTER] })]);
    const back = store.rollback("ratio", 1);
    if (back === undefined || !back.rolledBack) throw new Error(`not rolled back: ${back?.failedTests.join(", ")}`);
    return { description: back.record.description, tested: back.tested, current: store.currentOf("ratio")?.version };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) console.log(await main());
