// Step 3: a send_email tool that never runs unasked. The first run queues the send in a permission
// store and stops, with its tool turn saved. A person approves from another process
// (`omega permissions approve`), and a later process resumes the saved turn: the exact email the
// person read is the one that is sent, or the one they changed it to, and the model is not asked to
// write it again.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  FilePermissionStore,
  PermissionController,
  createOmega,
  createProviderFromModel,
  tool,
  type ModelProvider,
  type RuntimePendingToolTurn,
  type ToolApprovalHandler
} from "@future-agi/omega-core";
import { readTools } from "./01-read-and-draft.ts";
import { openMailbox, type Mailbox, type OutgoingEmail } from "./mailbox.ts";

export function sendTool(mailbox: Mailbox) {
  return tool({
    name: "send_email",
    description: "Send an email. It waits for Sam's approval before it leaves the mailbox.",
    inputSchema: { threadId: "string", to: "string", subject: "string", body: "string" },
    annotations: {
      risk: "high",
      approval: { mode: "always", reason: "Email leaves the mailbox." } // (1)
    },
    execute: ({ threadId, to, subject, body }: OutgoingEmail) => {
      mailbox.send({ threadId, to, subject, body }); // (2)
      return { sent: true, to };
    }
  });
}

/** Thrown by the approval handler: the run stops at the send, and its turn is saved. */
export class SendWaiting extends Error {
  constructor(readonly requestId: string) {
    super(`The email waits for approval: ${requestId}.`);
  }
}

/** First run: queue the send as a permission request, then stop the run. */
export function queueTheSend(controller: PermissionController): ToolApprovalHandler {
  return async (request, context) => {
    const queued = await controller.requestFromToolApproval(request, context); // (1)
    throw new SendWaiting(queued.id); // (2)
  };
}

/** On resume: approve only the call the person decided, with the arguments they read. */
export function theDecision(store: FilePermissionStore, requestId: string): ToolApprovalHandler {
  return async (request) => {
    const queued = await store.getRequest(requestId);
    const same = queued?.callId === request.callId &&
      isDeepStrictEqual(queued.arguments, request.arguments); // (3)
    if (queued === undefined || !same) {
      return { approved: false, reason: "Sam did not approve this email." };
    }
    if (queued.status === "approved") {
      const edited = queued.approvedArguments; // (4)
      return {
        approved: true,
        reason: edited === undefined ? "Approved by Sam." : "Sam approved it with his changes.",
        reviewerId: queued.reviewerId ?? "sam",
        ...(edited !== undefined ? { arguments: edited } : {})
      };
    }
    return { approved: false, reason: queued.decisionReason ?? "Sam did not approve this email." };
  };
}

export const ASSISTANT =
  "You are Sam's email assistant. Read the email the request names with read_email, then " +
  "reply to its sender with send_email in the same thread. Sign replies as Sam.";

export function createAssistant(
  dir: string,
  provider: ModelProvider,
  approveTool: ToolApprovalHandler
) {
  const mailbox = openMailbox(join(dir, "mailbox.json"));
  const app = createOmega({
    providers: [provider],
    tools: [...readTools(mailbox), sendTool(mailbox)],
    approveTool
  });
  const assistant = {
    id: "inbox-assistant",
    name: "Inbox assistant",
    instructions: ASSISTANT,
    model: provider.id,
    tools: ["list_inbox", "read_email", "send_email"]
  };
  return { app, assistant };
}

type Paused = {
  readonly threadId: string;
  readonly ask: string;
  readonly turn: RuntimePendingToolTurn;
};
const pausedFile = (dir: string) => join(dir, "paused-sends.json");
const loadPaused = (dir: string): Record<string, Paused> =>
  existsSync(pausedFile(dir)) ? JSON.parse(readFileSync(pausedFile(dir), "utf8")) : {};
const savePaused = (dir: string, paused: Record<string, Paused>) => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(pausedFile(dir), `${JSON.stringify(paused, null, 2)}\n`);
};
export const permissionStore = (dir: string) => join(dir, "tool-permissions.json");
export const permissionController = (dir: string) =>
  new PermissionController(new FilePermissionStore(permissionStore(dir)));

/** Process 1: reply in one thread. A send stops the run, and waits in the store. */
export async function reply(
  dir: string,
  provider: ModelProvider,
  threadId: string,
  ask: string,
  approveTool = queueTheSend(permissionController(dir))
) {
  const { app, assistant } = createAssistant(dir, provider, approveTool);
  const input = { input: ask, sessionId: threadId, userId: "sam" }; // (1)
  let turn: RuntimePendingToolTurn | undefined;
  try {
    const result = await app.runtime.run(assistant, input, {
      onToolApprovalPending: ({ index, messages }) => void (turn = { index, messages }) // (2)
    });
    return { status: "answered", text: String(result.content) } as const;
  } catch (error) {
    if (!(error instanceof SendWaiting) || turn === undefined) throw error;
    savePaused(dir, { ...loadPaused(dir), [error.requestId]: { threadId, ask, turn } });
    return { status: "waiting", requestId: error.requestId } as const;
  }
}

/** Process 3: resume every saved send that a person has decided. */
export async function resumeDecided(dir: string, provider: ModelProvider) {
  const store = new FilePermissionStore(permissionStore(dir));
  const finished = [];
  for (const [requestId, paused] of Object.entries(loadPaused(dir))) {
    const queued = await store.getRequest(requestId);
    if (queued === undefined || queued.status === "pending") continue; // (3)
    const { app, assistant } = createAssistant(dir, provider, theDecision(store, requestId));
    const input = { input: paused.ask, sessionId: paused.threadId, userId: "sam" };
    const result = await app.runtime.run(assistant, input, { pendingToolTurn: paused.turn }); // (4)
    const { [requestId]: _done, ...rest } = loadPaused(dir);
    savePaused(dir, rest);
    const sendResult = result.toolResults.find((call) =>
      call.id === queued.callId && call.name === "send_email" && call.ok &&
      (call.content as { sent?: boolean } | null)?.sent === true
    );
    const sentEmail = sendResult === undefined ? undefined :
      (queued.approvedArguments ?? queued.arguments) as OutgoingEmail;
    finished.push({ requestId, status: queued.status, text: String(result.content), sendResult, sentEmail });
  }
  return finished;
}

/** Every send that waits for a person, with the email as the model wrote it. */
export async function waitingSends(dir: string) {
  const store = new FilePermissionStore(permissionStore(dir));
  const pending = await store.listRequests({ status: "pending", toolName: "send_email" });
  return pending.map((request) => ({ id: request.id, email: request.arguments as OutgoingEmail }));
}

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna"),
  dir = ".omega/inbox-assistant",
  command: string | undefined = process.argv.slice(2).find((arg) => arg === "resume")
) {
  const mailbox = openMailbox(join(dir, "mailbox.json"));
  if (command === "resume") {
    const before = mailbox.sent().length;
    const finished = await resumeDecided(dir, provider);
    for (const done of finished) console.log(`${done.status}: ${done.text}`);
    for (const email of mailbox.sent().slice(before)) {
      console.log(`sent to ${email.to}: ${email.body}`); // only what this resume sent
    }
    return finished;
  }
  const ask = "Reply to email e-3 from Ana: Thursday at 10:00 or 15:00 works for me.";
  const outcome = await reply(dir, provider, "t-3", ask);
  console.log(outcome.status === "waiting" ? `waiting: ${outcome.requestId}` : outcome.text);
  for (const { id, email } of await waitingSends(dir)) {
    console.log(`${id} to ${email.to}: ${email.body}`);
  }
  console.log(`sent so far: ${mailbox.sent().length}`);
  return outcome;
}

if (process.argv[1] === import.meta.filename) {
  const { providerFromCommandLine } = await import("./model.ts"); // run it on a real model
  await main(providerFromCommandLine());
}
