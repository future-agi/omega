import { mkdtemp, rm } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main, standInModel } from "./call-tools-from-code.ts";

export async function run() {
  const workspace = await mkdtemp(join(realpathSync(tmpdir()), "omega-howto-codeact-"));
  const previous = process.env.PATH;
  process.env.PATH = `${join(process.execPath, "..")}:${previous ?? ""}`;
  try {
    const result = await main(workspace, standInModel());
    const first = result.toolResults[0]?.content as { stdout?: string; toolCalls?: number; rounds?: number } | undefined;
    console.log(`code printed: ${first?.stdout?.trim()}`);
    console.log(`tool calls: ${first?.toolCalls}, rounds: ${first?.rounds}`);
    return result;
  } finally {
    process.env.PATH = previous;
    await rm(workspace, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await run();
