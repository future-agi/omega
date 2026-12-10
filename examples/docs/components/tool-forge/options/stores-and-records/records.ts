// Stores and records: what a saved forged tool looks like on disk, how a new version is made, how a
// record becomes a callable tool again, the two health rules (unhealthy and quarantined), and how the
// versioned store keeps a retirement and re-tests a version before it rolls back to it.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FileForgedToolStore,
  FileToolHealthStore,
  ToolHealthLedger,
  VersionedFileForgedToolStore,
  compileForgedToolDefinition,
  emptyRate,
  isQuarantinedToolHealthRecord,
  isUnhealthy,
  makeForgedToolRecord,
  upsertForgedToolRecord
} from "@omega/core";

const V1 = "function ratio(input) { return { ratio: input.part / input.whole }; }";
const V2 = "function ratio(input) { if (!input.whole) throw new Error('whole must not be 0'); " +
  "return { ratio: input.part / input.whole }; }";

export async function main() {
  const dir = await mkdtemp(join(tmpdir(), "omega-forge-records-"));
  const lines: string[] = [];
  try {
    const v1 = makeForgedToolRecord({ // (1)
      name: "ratio",
      description: "part / whole",
      inputSchemaProperties: { part: { type: "number" }, whole: { type: "number" } },
      code: V1,
      capability: "ratio of two counts"
    });
    let records = upsertForgedToolRecord([], v1);
    records = upsertForgedToolRecord(records, { ...v1, successes: 5 }); // (2)
    lines.push(`same code again: v${records[0]!.version}, successes ${records[0]!.successes}`);
    records = upsertForgedToolRecord(records, { ...v1, code: V2 });
    lines.push(`new code: v${records[0]!.version}, successes ${records[0]!.successes}`);

    const store = new FileForgedToolStore(join(dir, "tools.json")); // (3)
    store.save(records);
    const onDisk = JSON.parse(await readFile(join(dir, "tools.json"), "utf8"))[0];
    lines.push(`on disk: ${Object.keys(onDisk).join(", ")}`);

    const health = new ToolHealthLedger(new FileToolHealthStore(join(dir, "health.json")));
    const tool = compileForgedToolDefinition(store.load()[0]!, health)!; // (4)
    for (const input of [{ part: 1, whole: 4 }, { part: 1, whole: 0 }, { part: 2, whole: 0 }]) {
      const out = await tool.execute(input, {} as never);
      lines.push(`ratio(${JSON.stringify(input)}) = ${JSON.stringify(out)}`);
    }
    health.recordCall("ratio", "error"); // (5)
    const rules = () => {
      const record = health.get("ratio");
      return `${record.calls} calls, ${record.errorCalls} errors, ${record.emptyConsumedTrips} ` +
        `empty consumed: emptyRate=${emptyRate(record)} unhealthy=${isUnhealthy(record)} ` +
        `quarantined=${isQuarantinedToolHealthRecord(record)}`;
    };
    lines.push(rules());
    health.recordEmptyConsumed("ratio"); // (6)
    lines.push(rules());

    const quarter = { name: "1 of 4", input: { part: 1, whole: 4 }, assertion: "equals", expected: { ratio: 0.25 } } as const;
    const zero = { name: "whole 0 throws", input: { part: 1, whole: 0 }, assertion: "throws", expected: null } as const;
    const versioned = new VersionedFileForgedToolStore(join(dir, "versioned.json")); // (7)
    versioned.save([{ ...v1, tests: [quarter] }]);
    versioned.save([v1]);
    versioned.save([{ ...v1, code: V2, tests: [quarter, zero] }]);
    versioned.save([{ ...versioned.currentOf("ratio")!, retired: true }]); // (8)
    const kept = versioned.versionsOf("ratio");
    lines.push(`versioned: kept ${kept.map((r) => `v${r.version}`)}, current v${versioned.currentOf("ratio")!.version}, ` +
      `retired=${versioned.currentOf("ratio")!.retired}`);
    lines.push(`v1 tests [${kept[0]!.tests!.map((t) => t.name)}], v2 tests [${kept[1]!.tests!.map((t) => t.name)}]`);
    lines.push(`v1 codeSha256 ${kept[0]!.codeSha256?.slice(0, 12)}..., v2 ${kept[1]!.codeSha256?.slice(0, 12)}...`);
    const back = versioned.rollback("ratio", 1)!; // (9)
    lines.push(`rollback to v1: rolledBack=${back.rolledBack} tested=${back.tested} ` +
      `failedTests=[${back.failedTests}], current v${versioned.currentOf("ratio")!.version}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
