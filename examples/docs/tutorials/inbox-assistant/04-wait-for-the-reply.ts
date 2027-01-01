// Step 4: after a send that asks a question, the thread waits for the answer in a stored workflow
// run. When the answer arrives, another process resumes that run, and an agent drafts the reply.
// The workflow never sends. To send the draft, pass it to step 3's assistant: its send_email waits.
import { join } from "node:path";
import {
  AgentWorkflowRunner,
  FileWorkflowRunStore,
  agentStep,
  continueWorkflowRunRecord,
  createOmega,
  createProviderFromModel,
  defineWorkflow,
  inputStep,
  outputStep,
  waitStep,
  workflowRunCheckpoint,
  workflowRunCheckpointsThrough,
  type ModelProvider
} from "@future-agi/omega-core";
import { openMailbox, type Email, type OutgoingEmail } from "./mailbox.ts";

export function followUp(model: string) {
  const answerer = {
    id: "answerer",
    name: "Answerer",
    instructions:
      "Write Sam's short reply to the answer below. Confirm what they chose. Sign as Sam.",
    model,
    tools: []
  };
  return defineWorkflow({
    id: "wait-for-the-reply",
    name: "Wait for the reply, then draft an answer",
    outputNodeId: "final",
    steps: [
      inputStep(),
      waitStep("reply", {
        resumeKey: "their-reply", // (1)
        reason: "Waiting for the other person to answer.",
        inputFrom: "input.subject"
      }),
      agentStep("answer", answerer, {
        inline: true,
        input: "We wrote: {{input.body}}\nThey replied: {{nodes.reply.value}}" // (2)
      }),
      outputStep("final", { input: { answer: "{{nodes.answer.content}}" } })
    ]
  });
}

export const runStore = (dir: string) => new FileWorkflowRunStore(join(dir, "workflow-runs.json"));

/** Process 1, right after a send: park the thread until the answer arrives. */
export async function waitForReply(dir: string, provider: ModelProvider, sent: OutgoingEmail) {
  const flow = followUp(provider.id);
  const run = await createOmega({ providers: [provider] }).runWorkflow(flow, { ...sent });
  return runStore(dir).save({ workflow: flow.workflow, input: { input: { ...sent } }, run });
}

/** Process 2, when mail arrives: resume the run that waits in its thread. */
export async function deliverReply(dir: string, provider: ModelProvider, email: Email) {
  const store = runStore(dir);
  const waiting = await store.list("waiting");
  const inThread = (run: (typeof waiting)[number]) =>
    (run.input.input as OutgoingEmail).threadId === email.threadId;
  const record = waiting.find(inThread);
  if (record === undefined) {
    throw new Error(`No run waits for a reply in ${email.threadId}.`); // (1)
  }
  const checkpoint = workflowRunCheckpoint(record, "latest");
  const metadata = { ...record.input.metadata, workflowResumes: { "their-reply": email.body } };
  const input = { ...record.input, metadata };
  const { runtime } = createOmega({ providers: [provider] });
  const runner = new AgentWorkflowRunner({ runtime });
  const run = await runner.resume(record.workflow, input, {
    checkpoint,
    previousCheckpoints: workflowRunCheckpointsThrough(record, checkpoint)
  });
  const saved = await store.save(continueWorkflowRunRecord({
    record, workflow: record.workflow, input, run, checkpointId: checkpoint.id, source: email.id
  }));
  const { threadId, to, subject } = record.input.input as OutgoingEmail;
  const answer = (saved.run.output as { answer: string }).answer;
  const mailbox = openMailbox(join(dir, "mailbox.json"));
  const draft = mailbox.saveDraft({ threadId, to, subject, body: answer }); // (2)
  return { status: saved.status, draft };
}

export const SENT: OutgoingEmail = {
  threadId: "t-3",
  to: "ana@acme.example",
  subject: "Re: Moving our call",
  body: "Hi Ana, Thursday works. Does 10:00 or 15:00 suit you better? Sam"
};
export const ANA_REPLIES: Email = {
  id: "e-4",
  threadId: "t-3",
  from: "ana@acme.example",
  subject: "Re: Moving our call",
  body: "15:00 is perfect, thanks! Ana"
};

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna"),
  dir = ".omega/inbox-assistant"
) {
  const parked = await waitForReply(dir, provider, SENT);
  console.log(`${parked.status}: ${SENT.threadId} "${SENT.subject}"`);
  openMailbox(join(dir, "mailbox.json")).receive(ANA_REPLIES);
  const { status, draft } = await deliverReply(dir, provider, ANA_REPLIES);
  console.log(`${status}: draft ${draft.id} to ${draft.to}: ${draft.body}`);
  return { parked, status, draft };
}

if (process.argv[1] === import.meta.filename) {
  const { providerFromCommandLine } = await import("./model.ts"); // run it on a real model
  await main(providerFromCommandLine());
}
