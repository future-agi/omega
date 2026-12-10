// The recorded OpenAI replies the short-term memory examples run against: no key, no network. Each
// exchange also states what the request must show the model, so a change to what a run sends fails
// the replay itself.
import { replyExchange } from "@omega/core/testing";

const MODEL = "openai:gpt-4o-mini";

export const FIRST_ANSWER = "Noted: your flight to Lisbon leaves at 07:40.";
export const SECOND_ANSWER = "Your flight to Lisbon leaves at 07:40.";

/** The two turns of conversation.ts. The second request must carry the first turn as history. */
export const CONVERSATION = [
  replyExchange(MODEL, { id: "01", text: FIRST_ANSWER }, { system: "Answer in one sentence.", tools: [] }),
  replyExchange(
    MODEL,
    { id: "02", text: SECOND_ANSWER },
    { userIncludes: ["My flight to Lisbon leaves at 07:40.", "When does my flight leave?"] }
  )
];

export const SUMMARY = "The traveller's flight to Lisbon leaves at 07:40.";
export const FINAL_ANSWER = "Your flight leaves at 07:40, and you are staying at the Alfama hotel.";

/**
 * The runs of long-conversation.ts: two turns, then the summarizer run that folds the first turn,
 * then the third turn, whose request starts with the summary instead of the first turn.
 */
export const LONG_CONVERSATION = [
  replyExchange(MODEL, { id: "01", text: FIRST_ANSWER }),
  replyExchange(MODEL, { id: "02", text: "Noted: three nights at the Alfama hotel." }),
  replyExchange(MODEL, { id: "03", text: SUMMARY }, {
    system: "Summarise in one sentence.",
    userIncludes: [`user: My flight to Lisbon leaves at 07:40.\nassistant: ${FIRST_ANSWER}`]
  }),
  replyExchange(MODEL, { id: "04", text: FINAL_ANSWER }, {
    system: "Answer in one sentence.",
    userIncludes: [SUMMARY, "When does my flight leave, and where am I staying?"]
  })
];
