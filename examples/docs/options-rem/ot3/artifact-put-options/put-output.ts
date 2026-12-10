// The command behind the ArtifactPutOptions output block: it runs put.ts in a fresh workspace
// against the recorded OpenAI replies, and prints both refs and the files the store holds.
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/options-rem/ot3/artifact-put-options/put-output.ts
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ArtifactRef } from "@omega/core";
import { withReplay } from "@omega/core/testing";
import { main as example } from "./put.ts";
import { WRITE_REPORT } from "./replies.ts";

function describe(name: string, ref: ArtifactRef, runId: string) {
  const metadata = ref.metadata === undefined ? "none" : JSON.stringify(ref.metadata);
  return [
    `${name}: ${ref.id.slice(0, 19)}…, ${ref.sizeBytes} bytes, kind ${ref.kind}`,
    `  contentType ${ref.contentType ?? "none"}, metadata ${metadata.replace(runId, "<run id>")}`
  ];
}

export async function main() {
  const workspace = await mkdtemp(join(tmpdir(), "omega-artifact-put-"));
  try {
    const { result } = await withReplay({ exchanges: WRITE_REPORT }, () =>
      example(workspace, join(workspace, ".artifacts"))
    );
    const { run, ref, again, stored } = result;
    const lines = [
      ...describe("ref", ref, run.id),
      ...describe("again", again, run.id),
      `same id: ${again.id === ref.id}; files in the store: ${stored.length}`
    ];
    for (const line of lines) console.log(line);
    return { lines, result };
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
