// The café assistant behind the page: two tools and one agent. With no key a scripted model plays the
// LLM: it picks the tool from the question and answers from the tool's result. With a live model
// (`omega hub run cafe-chat-page --live <model>`) the model decides both steps itself.
import { runAgent, tool, type ModelRequest } from "@omega/core";
import { lastToolOutputs, liveOrScripted } from "@omega/core/testing";

const HOURS: Record<string, string> = {
  monday: "8:00-18:00", tuesday: "8:00-18:00", wednesday: "8:00-18:00", thursday: "8:00-20:00",
  friday: "8:00-20:00", saturday: "9:00-15:00", sunday: "closed"
};
const MENU = [
  { item: "flat white", price: "3.20" },
  { item: "cardamom bun", price: "3.80" },
  { item: "tomato soup", price: "6.50" }
];

export const openingHours = tool({
  name: "opening_hours",
  description: "The café's opening hours for one day of the week, such as saturday.",
  inputSchema: { day: "string" },
  execute: ({ day }: { day: string }) => ({ day: day.toLowerCase(), hours: HOURS[day.toLowerCase()] ?? "unknown day" })
});

export const menu = tool({
  name: "menu",
  description: "Everything the café serves today, with prices in euros.",
  inputSchema: {},
  execute: () => ({ items: MENU })
});

/** The text of the last user message in a model request. */
function userText(request: ModelRequest): string {
  const last = request.messages.filter((message) => message.role === "user").at(-1);
  if (!last) return "";
  return typeof last.content === "string" ? last.content : last.content.map((part) => ("text" in part ? part.text : "")).join(" ");
}

/** A scripted turn that calls the tool the question asks for. */
function pickTool(request: ModelRequest) {
  const text = userText(request).toLowerCase();
  if (/menu|eat|drink|serve|coffee|price/.test(text)) return { content: "", toolCalls: [{ id: "call_1", name: "menu", arguments: {} }] };
  const day = Object.keys(HOURS).find((name) => text.includes(name)) ?? "monday";
  return { content: "", toolCalls: [{ id: "call_1", name: "opening_hours", arguments: { day } }] };
}

/** A scripted turn that answers from the tool result. */
function answer(request: ModelRequest) {
  const [result] = lastToolOutputs<{ day?: string; hours?: string; items?: typeof MENU }>(request);
  const output = result?.output ?? {};
  if (output.items) return { content: `Today we serve ${output.items.map((entry) => `${entry.item} (${entry.price} EUR)`).join(", ")}.` };
  return { content: output.hours === "closed" ? `We are closed on ${output.day}.` : `On ${output.day} we are open ${output.hours}.` };
}

/** The model: scripted with no key, the live one when OMEGA_LIVE_MODEL names it. */
export function createModel() {
  return liveOrScripted({
    maxCalls: Number(process.env.OMEGA_HUB_MAX_CALLS ?? 4),
    scripted: { id: "scripted-cafe", turns: [pickTool, answer] }
  });
}

export type CafeModel = ReturnType<typeof createModel>;

/** Ask the assistant one question. */
export async function ask(model: CafeModel, question: string) {
  const result = await runAgent(
    {
      name: "Café assistant",
      instructions: "You answer questions from visitors of a small café. Call opening_hours for opening times and menu for food and drinks, then answer in one short sentence.",
      model: model.id,
      tools: [openingHours, menu]
    },
    question,
    { providers: [model] }
  );
  return { reply: String(result.content), tools: result.toolResults.map((call) => call.name) };
}
