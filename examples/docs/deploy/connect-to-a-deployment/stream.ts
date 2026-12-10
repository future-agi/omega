// Stream a run of a deployed agent: start it with `runs.stream`, read its parts, and keep the last event id to resume.
import type { RemoteAgentClient } from "@omega/sdk";

// Start the run and read its stream to the end.
export async function streamAnswer(support: RemoteAgentClient, question: string) {
  const stream = await support.runs.stream({ entry: "support", input: question });
  const parts: Array<{ event: string; id: string | undefined }> = [];
  for await (const part of stream) parts.push({ event: part.event, id: part.id });
  return { runId: stream.run.id, lastEventId: stream.lastEventId(), parts };
}

// Open the same run again after the last id you saved: only later parts arrive.
export async function resumeAfter(support: RemoteAgentClient, runId: string, lastEventId: string) {
  const events: string[] = [];
  for await (const part of support.runs.joinStream(runId, { lastEventId })) events.push(part.event);
  return events;
}
