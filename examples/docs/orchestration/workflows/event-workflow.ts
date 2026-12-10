// An event-driven workflow: a start event fans out into three part events, collectEvents joins them,
// and the run ends when the stop event reaches the stream. The run lives in memory.
import { createEventWorkflow, workflowEvent } from "@omega/core";

export async function main() {
  const startEv = workflowEvent<{ topic: string }>({ name: "start" });
  const partEv = workflowEvent<string>({ name: "part" });
  const doneEv = workflowEvent<{ topic: string; parts: string[] }>({ name: "done" });

  const workflow = createEventWorkflow<{ topic: string }>({ name: "outline" });
  workflow.handle([startEv], (ctx, event) => {
    ctx.state.topic = event.data.topic;
    for (const part of ["intro", "body", "close"]) ctx.sendEvent(partEv.with(part)); // (1)
  });
  workflow.handle([partEv], (ctx, event) => {
    const parts = ctx.collectEvents(event, [partEv, partEv, partEv]); // (2)
    if (parts === undefined) return undefined;
    return doneEv.with({ topic: ctx.state.topic, parts: parts.map((part) => part.data) });
  });

  const { data, state } = await workflow.run(startEv.with({ topic: "ice" }), { until: doneEv }); // (1)
  return { data, state };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main()));
