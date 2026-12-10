// Admitted user code that starts a native thread itself: the KI-09 residual fixture (ledger L07a). Not Studio code.
import { Worker } from "node:worker_threads";
export const workflow = { id: "thread-residual", name: "Thread residual", nodes: [{ id: "input", kind: "input" }], edges: [] };
export function startUserThread() { return new Worker("process.exit(0)", { eval: true }); }
