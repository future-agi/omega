// Where a runtime's trace goes when you pass no `trace`: decided from the environment.
import {
  InMemoryTraceSink,
  resolveDefaultTraceSinkDetail,
  teeWithDefaultTraceEgress
} from "@omega/core";

const ENVIRONMENTS: Readonly<Record<string, Record<string, string>>> = {
  "nothing set": {},
  "OMEGA_TRACE_FILE": { OMEGA_TRACE_FILE: ".omega/trace.json" },
  "OTEL_EXPORTER_OTLP_ENDPOINT": { OTEL_EXPORTER_OTLP_ENDPOINT: "http://localhost:4318" },
  "both": {
    OMEGA_TRACE_FILE: ".omega/trace.json",
    OTEL_EXPORTER_OTLP_ENDPOINT: "http://localhost:4318"
  }
};

export async function main() {
  const rows = [];
  for (const [label, env] of Object.entries(ENVIRONMENTS)) {
    const detail = resolveDefaultTraceSinkDetail(env); // (1)
    const mine = new InMemoryTraceSink();
    const teed = teeWithDefaultTraceEgress(mine, env); // (2)
    const row = {
      label,
      sink: detail.sink.constructor.name,
      otlp: detail.otlp,
      file: detail.file ?? "none",
      canList: typeof (detail.sink as { list?: unknown }).list === "function",
      teeKeepsYourSink: teed === mine ? "unchanged" : "composite"
    };
    rows.push(row);
    console.log(
      `${label.padEnd(28)} ${row.sink.padEnd(19)} otlp: ${row.otlp ? "yes" : "no "}  ` +
        `file: ${row.file.padEnd(17)} list: ${row.canList ? "yes" : "no"}  ` +
        `tee: ${row.teeKeepsYourSink}`
    );
    detail.egress?.close(); // (3)
  }
  return rows;
}

if (process.argv[1] === import.meta.filename) await main();
