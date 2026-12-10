// Two FileMemoryStore instances over one file, writing at the same time: every write lands, and a
// record one of them deleted stays deleted when the other writes again.
import { FileMemoryStore } from "@omega/memory";

export async function main(filePath = ".omega/memory.json") {
  const first = new FileMemoryStore(filePath);
  const second = new FileMemoryStore(filePath); // (1)
  const fact = (content: string) =>
    ({ scope: "global" as const, content, tags: [], importance: 0.5 });

  await Promise.all([first.put(fact("FACT A")), second.put(fact("FACT B"))]); // (2)
  const forgotten = await first.put(fact("FORGET ME"));
  await first.delete(forgotten.id);
  await second.put(fact("FACT C")); // (3)

  const records = await new FileMemoryStore(filePath).list();
  const onDisk = records.map((record) => record.content).sort();
  console.log(`on disk: ${onDisk.join(", ")}`);
  const check = await first.isDurable(forgotten.id); // (4)
  console.log(`deleted record on disk: ${check}`);
  return onDisk;
}

if (process.argv[1] === import.meta.filename) await main();
