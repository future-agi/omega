import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VersionedFileForgedToolStore, makeForgedToolRecord, type ForgedToolRecord } from "@omega/core";

const V1 = "function ratio(input) { return { ratio: input.part / input.whole }; }";
const V2 = "function ratio(input) { if (!input.whole) throw new Error('0'); return { ratio: input.part / input.whole }; }";

export async function main() {
  const dir = await mkdtemp(join(tmpdir(), "omega-upgrade-rollback-"));
  try {
    const store = new VersionedFileForgedToolStore(join(dir, "tools.json"));
    store.save([makeForgedToolRecord({ name: "ratio", description: "v1", code: V1 })]);
    store.save([makeForgedToolRecord({ name: "ratio", description: "v2", code: V2 })]);
    const back = store.rollback("ratio", 1) as unknown as ForgedToolRecord | undefined; // the old result: the record
    return { description: back?.description, current: store.currentOf("ratio")?.version };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) console.log(await main());
