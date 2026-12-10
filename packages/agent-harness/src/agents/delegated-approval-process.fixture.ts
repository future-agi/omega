import { createOmegaAgent } from "./create.js";
import { approval, config, provider } from "./delegated-approval.fixture.js";
import { agentId } from "./phase3.fixture.js";

// One invocation owns one handle for exactly one segment. No continuation crosses stdout.
const [root, approvalId] = process.argv.slice(2);
if (!root) throw new Error("missing workspace");
const model = provider();
const prompts: string[] = [];
const handle = await createOmegaAgent({ ...config(root), provider: model, approval(request, context) {
  prompts.push(request.callId);
  return approvalId === undefined ? approval(request, context) : false;
} });
try {
  const sessionId = "delegated";
  const result = await handle.run(approvalId === undefined ? { sessionId, task: "Delegate the writing." }
    : { sessionId, resume: { approvalId, decisions: { cw: true } } });
  console.log(JSON.stringify({ status: result.status, output: result.output, prompts,
    childSession: result.traceEvents.find(event => event.kind === "run.started" && event.data.agentId === "writer")?.data.sessionId,
    requests: model.requests.map(agentId) }));
} finally { await handle.close(); }
