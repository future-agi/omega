// Tool memory: a forged tool is saved with its tested code, every call to it is scored, a tool that
// keeps failing in real use is re-forged, and every version is kept so you can roll back.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FileToolHealthStore,
  RuntimeToolForge,
  ToolHealthLedger,
  VersionedFileForgedToolStore,
  createImproveTool,
  type IterativeCodegenPort
} from "@omega/core";

const V1 = 'function human_bytes(input) { const units = ["B", "KB", "MB"]; ' +
  "const i = input.bytes > 0 ? Math.floor(Math.log(input.bytes) / Math.log(1024)) : 0; " +
  'return units[i] ? { text: (input.bytes / 1024 ** i).toFixed(1) + " " + units[i] } : null; }';
const V2 = V1.replace('["B", "KB", "MB"]', '["B", "KB", "MB", "GB", "TB", "PB"]');

export const writer: IterativeCodegenPort = {
  generate: (_gap, _peers, priorFailures) => ({
    code: priorFailures.some((failure) => failure.includes("UNHEALTHY")) ? V2 : V1,
    description: "A byte count as a readable size.",
    tests: [
      { name: "two KB", input: { bytes: 2048 }, assertion: "equals", expected: { text: "2.0 KB" } }
    ],
    inputSchema: { bytes: { type: "number" } }
  })
};

async function humanBytes(forge: RuntimeToolForge, bytes: number): Promise<string> {
  const tool = forge.getRegisteredTool("human_bytes");
  return JSON.stringify(await tool?.execute({ bytes }, {} as never));
}

export async function main() {
  const dir = await mkdtemp(join(tmpdir(), "omega-tool-memory-"));
  const file = join(dir, "tools.json");
  const lines: string[] = [];
  try {
    const store = new VersionedFileForgedToolStore(file); // (1)
    const health = new ToolHealthLedger(new FileToolHealthStore(join(dir, "health.json"))); // (2)
    const forge = new RuntimeToolForge({
      codegen: writer,
      store,
      health,
      selfHeal: true,
      unhealthyMinCalls: 3
    });
    await forge.forge({ capability: "human_bytes", reason: "Report log sizes.", turn: 1 });

    for (const bytes of [512, 3_500_000, 5e9, 8e9, 2e12]) { // (3)
      lines.push(`human_bytes(${bytes}) = ${await humanBytes(forge, bytes)}`);
    }
    const record = health.get("human_bytes");
    const sick = forge.unhealthyTools().length > 0;
    lines.push(`health: ${record.calls} calls, ${record.emptyCalls} empty, unhealthy=${sick}`);

    const pass = await createImproveTool({ forge }).execute({}, {} as never); // (4)
    lines.push(`improve_tool: ${JSON.stringify(pass)}`);
    lines.push(`human_bytes(5e9) = ${await humanBytes(forge, 5e9)}`);
    const versions = store.versionsOf("human_bytes").map((saved) => saved.version);
    lines.push(`versions kept: ${versions.join(", ")}`);

    const reopen = () =>
      new RuntimeToolForge({ codegen: writer, store: new VersionedFileForgedToolStore(file) });
    lines.push(`next process, before any forge: ${await humanBytes(reopen(), 5e9)}`); // (5)
    store.rollback("human_bytes", 1); // (6)
    lines.push(`after rollback to version 1: ${await humanBytes(reopen(), 5e9)}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
