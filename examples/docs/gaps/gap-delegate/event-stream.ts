// Delegated work, the worker event stream: the parser a worker runtime feeds its stdout to. It
// joins lines split across chunks, ignores lines without a known prefix, records a parse error for
// a bad payload, and stops at its event limit.
import { createOmegaWorkerRuntimeEventStreamParser } from "@omega/core";

export async function main() {
  const seen: string[] = [];
  const parser = createOmegaWorkerRuntimeEventStreamParser({
    maxEvents: 2, // (1)
    onEvent: (event) => void seen.push(event.kind)
  });
  await parser.onChunk("stdout", 'OMEGA_TURN {"kind":"progress","content":"editing src/pri');
  await parser.onChunk("stdout", 'ce.js"}\nnpm warn: ignored, no prefix\n'); // (2)
  await parser.onChunk("stderr", "OMEGA_EVENT: {not json}\n");
  await parser.onChunk("stdout", 'OMEGA_TURN {"kind":"result","content":"done"}\n');
  await parser.onChunk("stdout", 'OMEGA_TURN {"kind":"result","content":"done again"}');
  await parser.close(); // (3)
  for (const event of parser.events) {
    console.log(`event ${event.index}: ${event.kind} "${event.content}" (${event.source})`);
  }
  for (const error of parser.errors) {
    console.log(`error on ${error.source} line ${error.lineNumber}: ${error.linePreview}`);
  }
  console.log(`onEvent saw: ${seen.join(", ")}`);
  return parser;
}

if (process.argv[1] === import.meta.filename) await main();
