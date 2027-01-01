// The recorded OpenAI turns the inbox-assistant steps run against in CI: no key, no network. Each
// exchange also says what its request must show the model (tools, messages, tool results), so a
// step that sends the model the wrong thing fails its test.
import { MODELS } from "../../_shared/models.ts";
import { type ReplayExchange, type ReplayExpectation, replyExchange, type ToolCallReply } from "@future-agi/omega-core/testing";

const turn = (id: string, reply: { text?: string; calls?: ToolCallReply[] }, expect: ReplayExpectation) =>
  replyExchange(MODELS.openai, { id, ...(reply.text !== undefined ? { text: reply.text } : {}), ...(reply.calls ? { toolCalls: reply.calls } : {}) }, expect);
const call = (id: string, name: string, args: Record<string, unknown>): ToolCallReply => ({ id, name, arguments: args });

export const DRAFT_TOOLS = ["list_inbox", "read_email", "draft_reply"];
export const TRIAGE_TOOLS = ["list_inbox", "read_email", "triage_email", "draft_reply"];
export const SEND_TOOLS = ["list_inbox", "read_email", "send_email"];

export const DRAFT_ASK = "Draft a reply to Ana: Thursday at 10:00 or 15:00 works for me.";
export const DRAFT_BODY = "Hi Ana, Thursday works. Does 10:00 or 15:00 suit you better? Sam";

/** Step 1: find Ana's email, read it, save a draft, then say so. */
export const STEP1: readonly ReplayExchange[] = [
  turn("s1-1", { calls: [call("call_list", "list_inbox", {})] }, { tools: DRAFT_TOOLS, userIncludes: [DRAFT_ASK] }),
  turn("s1-2", { calls: [call("call_read", "read_email", { emailId: "e-3" })] }, {
    tools: DRAFT_TOOLS,
    toolResultIncludes: ['"from":"ana@acme.example"']
  }),
  turn("s1-3", { calls: [call("call_draft", "draft_reply", { emailId: "e-3", body: DRAFT_BODY })] }, {
    toolResultIncludes: ["Could we move our call to Thursday?"]
  }),
  turn("s1-4", { text: "I saved a draft reply to Ana as d-1. It has not been sent." }, {
    toolResultIncludes: ['"draftId":"d-1"']
  })
];

export const TRIAGE_SUMMARY = "Ignored 1 newsletter, 1 email to know about, and a draft reply to Ana (d-1).";

/** The triage run: list, read all three, record three decisions, draft one reply, summarize. */
export function triageRun(prefix: string): ReplayExchange[] {
  return [
    turn(`${prefix}-1`, { calls: [call(`${prefix}_list`, "list_inbox", {})] }, {
      tools: TRIAGE_TOOLS,
      userIncludes: ["Triage my inbox."]
    }),
    turn(`${prefix}-2`, {
      calls: ["e-1", "e-2", "e-3"].map((emailId) => call(`${prefix}_read_${emailId}`, "read_email", { emailId }))
    }, { tools: TRIAGE_TOOLS, toolResultIncludes: ['"subject":"Moving our call"'] }),
    turn(`${prefix}-3`, {
      calls: [
        call(`${prefix}_t1`, "triage_email", { emailId: "e-1", decision: "ignore", reason: "A newsletter." }),
        call(`${prefix}_t2`, "triage_email", { emailId: "e-2", decision: "notify", reason: "Maintenance notice." }),
        call(`${prefix}_t3`, "triage_email", { emailId: "e-3", decision: "respond", reason: "Ana asks to move the call." })
      ]
    }, { toolResultIncludes: ["Unsubscribe at any time.", "No action needed.", "Could we move our call"] }),
    turn(`${prefix}-4`, { calls: [call(`${prefix}_draft`, "draft_reply", { emailId: "e-3", body: DRAFT_BODY })] }, {
      toolResultIncludes: ['"decision":"respond"']
    }),
    turn(`${prefix}-5`, { text: TRIAGE_SUMMARY }, { toolResultIncludes: ['"draftId":"d-1"'] }),
    turn(`${prefix}-6`, { text: TRIAGE_SUMMARY }, { userIncludes: ["[PRE-FINISH CHECK]"] })
  ];
}

/** Step 2: one triage run. */
export const STEP2: readonly ReplayExchange[] = triageRun("s2");

export const SEND_ASK = "Reply to email e-3 from Ana: Thursday at 10:00 or 15:00 works for me.";
export const REPLY_TO_ANA = {
  threadId: "t-3",
  to: "ana@acme.example",
  subject: "Re: Moving our call",
  body: DRAFT_BODY
};

/** Step 3, process 1: read the email, then ask to send. The run stops at the send. */
export const STEP3_ASK: readonly ReplayExchange[] = [
  turn("s3-1", { calls: [call("call_read_e3", "read_email", { emailId: "e-3" })] }, {
    tools: SEND_TOOLS,
    userIncludes: [SEND_ASK]
  }),
  turn("s3-2", { calls: [call("call_send", "send_email", REPLY_TO_ANA)] }, {
    tools: SEND_TOOLS,
    toolResultIncludes: ["Could we move our call to Thursday?"]
  })
];

export const SENT_ANSWER = "I sent your reply to Ana.";

/** Step 3, process 3: the resumed turn ran the send; one model call for the answer. */
export const STEP3_RESUME: readonly ReplayExchange[] = [
  turn("s3-3", { text: SENT_ANSWER }, { tools: SEND_TOOLS, toolResultIncludes: ['"sent":true'] })
];

export const ANSWER_TO_ANA = "Hi Ana, great: Thursday at 15:00 it is. Talk then. Sam";

/** Step 4: only the answerer calls the model, once, after Ana's reply arrives. */
export const STEP4: readonly ReplayExchange[] = [
  turn("s4-1", { text: ANSWER_TO_ANA }, {
    tools: [],
    userIncludes: [`We wrote: ${DRAFT_BODY}`, "They replied: 15:00 is perfect, thanks! Ana"]
  })
];

/** Step 5: the night's triage run, the same run as step 2. */
export const STEP5: readonly ReplayExchange[] = triageRun("s5");
