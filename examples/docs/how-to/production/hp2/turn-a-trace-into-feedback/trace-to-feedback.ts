// "Turn a trace into feedback": the order desk runs in production and writes its trace to a file;
// a failed run's trace becomes a regression case, which you replay once the failure is fixed. Run
// from the project directory, which holds omega.agent.json.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import {
  FileTraceSink,
  createOmega,
  createProviderFromModel,
  createRegressionSuiteFromTraceEvents,
  parseAgentSpec,
  tool,
  type EvalSuite,
  type TraceSink
} from "@omega/core";

const TRACE_FILE = ".omega/traces/production.json";

/** The order service. `down` makes it fail as it did in production. */
const lookupOrder = (down: boolean) =>
  tool({
    name: "lookup_order",
    description: "Look up an order's status by its id.",
    inputSchema: { orderId: "string" },
    annotations: { readOnly: true },
    execute: ({ orderId }: { orderId: string }) => {
      if (down) throw new Error("Order service timed out");
      return { orderId, status: "shipped" };
    }
  });

/** The app: the spec file, the tool's code, and where the trace goes. */
export function orderDesk(trace: TraceSink, { down = false } = {}) {
  const spec = parseAgentSpec(JSON.parse(readFileSync("omega.agent.json", "utf8")));
  return createOmega({
    providers: [createProviderFromModel(spec.model)],
    agents: [spec],
    tools: [lookupOrder(down)],
    trace // (1)
  });
}

// Step 2: every production run appends its events to the trace file.
export async function answer(question: string, options: { down?: boolean } = {}) {
  const result = await orderDesk(new FileTraceSink(TRACE_FILE), options).run(question);
  return result; // (1)
}

// Step 4: turn one run's trace into a regression suite, and say what the answer must contain.
export async function regressionFromTrace(traceId: string, question: string) {
  const events = await new FileTraceSink(TRACE_FILE).list(traceId); // (1)
  const suite = createRegressionSuiteFromTraceEvents(events, {
    id: "order-lookup-timeout",
    input: question, // (2)
    expectedOutputContains: ["shipped"] // (3)
  });
  mkdirSync("regressions", { recursive: true });
  const file = "regressions/order-lookup-timeout.eval.json";
  writeFileSync(file, `${JSON.stringify(suite, null, 2)}\n`);
  return suite;
}

// Step 5: replay the case against the agent, with the order service fixed or still down.
export async function replay(suite: EvalSuite, options: { down?: boolean } = {}) {
  const trace = new FileTraceSink(".omega/traces/replay.json");
  return orderDesk(trace, options).evaluate(suite);
}
