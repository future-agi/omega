// Recorded OpenAI replies for the "Migrate from LangGraph" examples (wire replay: no key, no
// network). The model's words are recorded; the provider, the runtime, the workflow runner and the
// tools run for real. Each exchange also states what the request must show the model.
import { MODELS } from "../../../../_shared/models.ts";
import { type ReplayExchange, replyExchange } from "@omega/core/testing";

export const SUM_ANSWER = "3 + 4 = 7.";

/** calculator.ts: the model calls add, then answers from its result. */
export const CALCULATOR: readonly ReplayExchange[] = [
  replyExchange(
    MODELS.openai,
    { id: "01", toolCalls: [{ id: "call_01", name: "add", arguments: { a: 3, b: 4 } }] },
    { tools: ["add", "multiply", "divide"], userIncludes: ["Add 3 and 4."] }
  ),
  replyExchange(MODELS.openai, { id: "02", text: SUM_ANSWER }, { toolResultIncludes: ["7"] })
];

export const TOPIC = "penguins";
export const PUN = "Penguins love ice cream: they never lose their cool.";
export const LIMERICK = "A penguin who lived on the floe / ate ice cream wherever he'd go.";

/** joke-graph.ts: the topic step, then the joke step. */
export function jokeRun(joke = PUN, style = "pun"): ReplayExchange[] {
  return [
    replyExchange(MODELS.openai, { id: "01", text: TOPIC }, {
      system: "Name one topic for a joke about the subject. Reply with the topic only.",
      tools: [],
      userIncludes: ["ice cream"]
    }),
    replyExchange(MODELS.openai, { id: "02", text: joke }, {
      system: "Write a one-line joke.",
      userIncludes: [`Write a ${style} about ${TOPIC}.`]
    })
  ];
}

/** time-travel.ts: the original run, then only the joke step again, with the new style. */
export const TIME_TRAVEL: readonly ReplayExchange[] = [...jokeRun(), jokeRun(LIMERICK, "limerick")[1]!];

export const QUESTION = "What's the combined headcount of the FAANG companies in 2024?";
export const HEADCOUNTS = "Meta 67,317; Apple 164,000; Amazon 1,551,000; Netflix 14,000; Alphabet 181,269.";
export const TOTAL = "The FAANG companies had 1,977,586 employees combined in 2024.";

const SUPERVISOR = "You are a team supervisor managing a research expert and a math expert. For current events, " +
  "hand off to research_expert. For math problems, hand off to math_expert.";
const handoff = (id: string, agent: string, reason: string) => ({ id: `call_${id}`, name: "omega_handoff", arguments: { agent, reason } });

/**
 * supervisor.ts: the supervisor hands off to the research expert, which searches and hands back;
 * then to the math expert, which adds and hands back; then the supervisor answers. Four hops.
 */
export const SUPERVISED: readonly ReplayExchange[] = [
  replyExchange(
    MODELS.openai,
    { id: "s1", toolCalls: [handoff("s1", "research_expert", "Find each FAANG company's 2024 headcount.")] },
    { system: SUPERVISOR, tools: ["ask_agent", "ask_agent_result", "omega_handoff"], userIncludes: [QUESTION] }
  ),
  replyExchange(
    MODELS.openai,
    { id: "r1", toolCalls: [{ id: "call_r1", name: "web_search", arguments: { query: "FAANG headcount 2024" } }] },
    {
      tools: ["web_search", "ask_agent", "ask_agent_result", "omega_handoff"],
      userIncludes: [QUESTION, "Continue this task. Handoff context: Find each FAANG company's 2024 headcount."]
    }
  ),
  replyExchange(
    MODELS.openai,
    { id: "r2", text: HEADCOUNTS, toolCalls: [handoff("r2", "supervisor", "Headcounts found; they need adding up.")] },
    { toolResultIncludes: ["Amazon 1,551,000"] }
  ),
  replyExchange(
    MODELS.openai,
    { id: "s2", toolCalls: [handoff("s2", "math_expert", "Add 67317, 164000, 1551000, 14000 and 181269.")] },
    { system: SUPERVISOR, userIncludes: ["Continue this task. Handoff context: Headcounts found; they need adding up."] }
  ),
  replyExchange(
    MODELS.openai,
    { id: "m1", toolCalls: [{ id: "call_m1", name: "sum", arguments: { numbers: [67317, 164000, 1551000, 14000, 181269] } }] },
    { tools: ["sum", "ask_agent", "ask_agent_result", "omega_handoff"] }
  ),
  replyExchange(
    MODELS.openai,
    { id: "m2", text: "The total is 1,977,586.", toolCalls: [handoff("m2", "supervisor", "Total computed.")] },
    { toolResultIncludes: ["1977586"] }
  ),
  replyExchange(
    MODELS.openai,
    { id: "s3", text: TOTAL },
    { system: SUPERVISOR, userIncludes: ["Continue this task. Handoff context: Total computed."] }
  )
];
