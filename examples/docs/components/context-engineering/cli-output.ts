// The command behind the `omega context` output block. It runs the built CLI in a temporary
// directory: two captures of the same agent and input, with one memory record added in between,
// then list, diff and repair-compare. Ids change on every run, so they are printed as placeholders.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { FileMemoryStore } from "@omega/core";

const CLI = fileURLToPath(new URL("../../../../packages/cli/dist/index.js", import.meta.url));

const SPEC = {
  id: "seats",
  name: "Seats",
  instructions: "Pick a seat for the traveller.",
  model: "echo",
  memory: { enabled: true, scopes: ["user"], topK: 3 }
};

export async function main(): Promise<string[]> {
  const dir = await mkdtemp(join(tmpdir(), "omega-context-cli-"));
  await writeFile(join(dir, "omega.agent.json"), JSON.stringify(SPEC, null, 2));
  const memory = new FileMemoryStore(join(dir, "memory.json"));
  const remember = (content: string) =>
    memory.put({ scope: "user", ownerId: "ada", content, tags: [], importance: 0.8 });

  const lines: string[] = [];
  const ids = new Map<string, string>();
  const stable = (text: string) =>
    text
      .replace(/ctxrec_[0-9a-f]{20}/g, (id) => {
        if (!ids.has(id)) ids.set(id, `<record ${ids.size + 1}>`);
        return ids.get(id)!;
      })
      .replace(/ctxv_[0-9a-f]{8}/g, "<version>")
      .replace(/ctxrepair_[0-9a-f]{20}/g, "<comparison>")
      .replace(/run_[0-9a-f-]{36}/g, "<run>")
      .replace(/trace_[0-9a-f-]{36}/g, "<trace>");
  const omega = (...args: string[]) => {
    const out = execFileSync(process.execPath, [CLI, "context", ...args], {
      cwd: dir,
      encoding: "utf8"
    });
    const shown = args.map((arg) => (arg.includes(" ") ? JSON.stringify(arg) : arg)).join(" ");
    lines.push(stable(`$ omega context ${shown}`));
    lines.push(...stable(out.trimEnd()).split("\n"), "");
    return out;
  };
  const recordId = (out: string) => /ctxrec_[0-9a-f]{20}/.exec(out)![0];
  const capture = () =>
    omega(
      "capture", "--spec", "omega.agent.json", "--input", "Pick a seat for me.", "--user-id", "ada",
      "--memory-store", "memory.json", "--store", "contexts.json", "--rendered"
    );

  try {
    await remember("Ada wants a window seat.");
    const first = recordId(capture());
    await remember("Ada needs a seat near the front.");
    const second = recordId(capture());
    omega("list", "--store", "contexts.json");
    omega("diff", "--from", first, "--to", second, "--store", "contexts.json");
    omega("repair-compare", "--before", first, "--after", second, "--store", "contexts.json");
    return lines.slice(0, -1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));
