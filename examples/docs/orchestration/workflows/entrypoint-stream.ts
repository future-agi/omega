// Stream an entrypoint: stream() runs one invoke and yields task results and progress as they happen.
import { entrypoint, reportToolProgress, task } from "@omega/core";

export async function main() {
  const load = task("load", () => { reportToolProgress("loading"); return { rows: 3 }; });
  const summarize = task("summarize", (rows: number) => ({ summary: `${rows} rows` }));
  const report = entrypoint({ name: "report" }, async () => {
    const { rows } = await load();
    return summarize(rows);
  });

  const chunks: { mode: string; chunk: unknown }[] = [];
  for await (const entry of report.stream(null, { threadId: "run-1", streamMode: ["updates", "custom"] })) { // (1)
    chunks.push(entry);
  }
  console.log(chunks.map((entry) => `${entry.mode} ${JSON.stringify(entry.chunk)}`).join("\n"));
  return chunks;
}

if (process.argv[1] === import.meta.filename) await main();
