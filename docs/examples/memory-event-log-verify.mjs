// Opening this log is read-only: a torn trailing fragment is reported (tornTail: true), and only the first append cuts it.

import { createMemoryEventLog } from "@omega/core";
const log = createMemoryEventLog({ filePath: "./events.jsonl", vectorCache: false });
console.log(log.loadReport());   // did anything fail to load?
console.log(log.verifyChain());  // is what loaded internally consistent?
