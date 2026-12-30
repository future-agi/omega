// The recorded OpenAI turns the chatbot steps run against in CI: no key, no network. A recorded reply
// cannot read memory, so each exchange also says what its request must show the model (tools, the
// user's message, tool results), and checkpoints.test.ts checks the memory block in each system
// prompt. A step that recalls the wrong records fails its test.
import { MODELS } from "../../_shared/models.ts";
import { type ReplayExchange, type ReplayExpectation, replyExchange, type ToolCallReply } from "@future-agi/omega-core/testing";

const turn = (id: string, reply: { text?: string; calls?: ToolCallReply[] }, expect: ReplayExpectation) =>
  replyExchange(MODELS.openai, { id, ...(reply.text !== undefined ? { text: reply.text } : {}), ...(reply.calls ? { toolCalls: reply.calls } : {}) }, expect);
const remember = (id: string, fact: string): ToolCallReply => ({ id, name: "remember", arguments: { fact } });

export const FLIGHT = "My flight to Lisbon leaves at 07:40 from gate B12.";
export const NOTED = "Noted: your Lisbon flight leaves at 07:40 from gate B12.";
export const WHEN = "When does my flight leave, and from which gate?";
export const ANSWER = "Your flight leaves at 07:40 from gate B12.";
export const WHEN_ELSEWHERE = "When does my flight leave?";
export const NOTHING = "I have nothing noted about a flight in this conversation.";

/** Step 1: two turns in trip-1, then one in trip-2. */
export const STEP1: readonly ReplayExchange[] = [
  turn("s1-1", { text: NOTED }, { tools: [], userIncludes: [FLIGHT] }),
  turn("s1-2", { text: ANSWER }, { tools: [], userIncludes: [WHEN] }),
  turn("s1-3", { text: NOTHING }, { tools: [], userIncludes: [WHEN_ELSEWHERE] })
];

export const MAYA_MONDAY = "I'm vegetarian, and I always want a window seat. Please remember that.";
export const MEAL = "Meal preference: vegetarian meals.";
export const SEAT = "Seat preference: a window seat on every flight.";
export const MAYA_SAVED = "Saved: vegetarian meals, and a window seat on every flight.";
export const BOOK = "Book my seat on Friday's flight to Oslo and order my meal.";
export const MAYA_BOOKED = "Booked a window seat on Friday's flight to Oslo, with a vegetarian meal.";
export const PLAIN_BOOKED = "Booked a seat on Friday's flight to Oslo, with the standard meal.";

/** Maya's Monday: the model saves two preferences with `remember`, then confirms. */
export const MAYA_SAVES: readonly ReplayExchange[] = [
  turn("m1", { calls: [remember("call_meal", MEAL), remember("call_seat", SEAT)] }, { tools: ["remember"], userIncludes: [MAYA_MONDAY] }),
  turn("m2", { text: MAYA_SAVED }, { tools: ["remember"], toolResultIncludes: [`"fact":"${MEAL}"`, `"fact":"${SEAT}"`] })
];

/** Step 2: Maya saves her preferences; Friday, Maya and Sam each ask for a booking. */
export const STEP2: readonly ReplayExchange[] = [
  ...MAYA_SAVES,
  turn("f1", { text: MAYA_BOOKED }, { tools: ["remember"], userIncludes: [BOOK] }),
  turn("f2", { text: PLAIN_BOOKED }, { tools: ["remember"], userIncludes: [BOOK] })
];

export const MASKED_EMAIL = "Manager: [REDACTED:pii.email]";
export const MASKED_KEY = "AWS key: [REDACTED:secret.aws-access-key-id]";
export const SECRETS_ANSWER = "I saved your manager and your AWS key with the email and the key masked. Keep the real key in a secret manager.";

/** Step 3: the model asks to save the email and the key; the stored copies come back masked. */
export function step3(text: string, email: string, key: string): readonly ReplayExchange[] {
  return [
    turn("k1", { calls: [remember("call_manager", `Manager: ${email}`), remember("call_key", `AWS key: ${key}`)] }, {
      tools: ["remember"],
      userIncludes: [text]
    }),
    turn("k2", { text: SECRETS_ANSWER }, { toolResultIncludes: [MASKED_EMAIL, MASKED_KEY] })
  ];
}

/** Step 4: Maya's Monday, then the same Friday question on the file and on the database. */
export const STEP4: readonly ReplayExchange[] = [
  ...MAYA_SAVES,
  turn("d1", { text: MAYA_BOOKED }, { userIncludes: [BOOK] }),
  turn("d2", { text: MAYA_BOOKED }, { userIncludes: [BOOK] })
];

export const SAM_MONDAY = "I always want an aisle seat. Please remember that.";
export const AISLE = "Seat preference: an aisle seat on every flight.";
export const SAM_SAVED = "Saved: an aisle seat on every flight.";
export const SAM_BOOKED = "Booked an aisle seat on Friday's flight to Oslo, with the standard meal.";

/** Step 5: Maya and Sam save preferences, Maya is erased, then both ask for a booking. */
export const STEP5: readonly ReplayExchange[] = [
  ...MAYA_SAVES,
  turn("a1", { calls: [remember("call_aisle", AISLE)] }, { tools: ["remember"], userIncludes: [SAM_MONDAY] }),
  turn("a2", { text: SAM_SAVED }, { toolResultIncludes: [`"fact":"${AISLE}"`] }),
  turn("e1", { text: PLAIN_BOOKED }, { userIncludes: [BOOK] }),
  turn("e2", { text: SAM_BOOKED }, { userIncludes: [BOOK] })
];
