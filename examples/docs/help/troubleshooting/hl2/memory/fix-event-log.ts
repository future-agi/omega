// Check an event log when you open it: loadReport() lists every line that did not load, and
// strictLoad refuses to open a log with any, instead of dropping them.
import { createMemoryEventLog } from "@omega/memory";

export function openChecked(filePath: string) {
  const log = createMemoryEventLog({ filePath, strictLoad: true }); // (1)
  const chain = log.verifyChain(); // (2)
  if (!chain.ok) {
    throw new Error(`Event log chain broken at seq ${chain.brokenAtSeq}: ${chain.reason}`);
  }
  return log;
}

export function main(filePath: string) {
  return openChecked(filePath).list().length;
}
