// selfHeal, unhealthyThreshold, unhealthyMinCalls and maxRepairAttempts: a tool that keeps
// returning nothing in real use is repaired, and retired when the repair does not make it healthy.
import {
  InMemoryForgedToolStore,
  RuntimeToolForge,
  ToolHealthLedger,
  type IterativeCodegenPort
} from "@omega/core";

const BYTES_TO_MB = 'function human_bytes(input) { const units = ["B", "KB", "MB"]; ' +
  "const i = input.bytes > 0 ? Math.floor(Math.log(input.bytes) / Math.log(1024)) : 0; " +
  'return units[i] ? { text: (input.bytes / 1024 ** i).toFixed(1) + " " + units[i] } : null; }';

export const writer: IterativeCodegenPort = { // (1)
  generate: () => ({
    code: BYTES_TO_MB,
    description: "A byte count as a readable size.",
    tests: [
      { name: "two KB", input: { bytes: 2048 }, assertion: "equals", expected: { text: "2.0 KB" } }
    ],
    inputSchema: { bytes: { type: "number" } }
  })
};

export async function main() {
  const store = new InMemoryForgedToolStore();
  const health = new ToolHealthLedger();
  const forge = new RuntimeToolForge({
    codegen: writer,
    store, // (2)
    health,
    selfHeal: true,
    unhealthyThreshold: 0.5, // (3)
    unhealthyMinCalls: 3,
    maxRepairAttempts: 1, // (4)
    now: () => "2026-09-27T09:00:00.000Z"
  });
  await forge.forge({ capability: "human_bytes", reason: "Report log sizes.", turn: 1 });

  const lines: string[] = [];
  const call = (bytes: number) =>
    forge.getRegisteredTool("human_bytes")?.execute({ bytes }, {} as never);
  const sick = () => forge.unhealthyTools().map((record) => record.name);
  for (const bytes of [5e9, 8e9]) await call(bytes);
  lines.push(`after 2 empty calls: unhealthy=[${sick()}]`); // (5)
  await call(2e12);
  lines.push(`after 3 empty calls: unhealthy=[${sick()}]`);

  for (const pass of [1, 2]) {
    const { repaired, retired } = await forge.runHealthPass(); // (6)
    lines.push(`health pass ${pass}: repaired=[${repaired}] retired=[${retired}]`);
  }
  const saved = store.load()[0]!;
  lines.push(`registered: [${forge.registeredTools().map((t) => t.name)}]`);
  lines.push(`saved: ${saved.name} v${saved.version} retired=${saved.retired} ` +
    `at ${saved.updatedAt}`);
  const reopened = new RuntimeToolForge({ codegen: writer, store }); // (7)
  const names = reopened.registeredTools().map((tool) => tool.name);
  lines.push(`a new forge on the same store registers: [${names}]`);
  for (const line of lines) console.log(line);
  return { lines, health, store };
}

if (process.argv[1] === import.meta.filename) await main();
