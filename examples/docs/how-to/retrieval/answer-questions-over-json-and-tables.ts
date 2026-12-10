import { createJsonQuestionAnswerer, createProviderFromModel, createTableQuestionAnswerer, type ModelProvider } from "@omega/core";

/** Rows in memory: one object per city. */
export const CITIES = [
  { city: "Tokyo", country: "Japan", people: 37_400_000 },
  { city: "Delhi", country: "India", people: 31_000_000 },
  { city: "Lagos", country: "Nigeria", people: 15_000_000 },
];

/** Build the chain over the rows. */
export function createCityAnswerer(model: ModelProvider) {
  return createTableQuestionAnswerer({
    rows: CITIES, // (1)
    model, // (2)
    columnDescriptions: { people: "residents of the urban area" }, // (3)
    sampleRows: 2, // (4) rows shown to the model; 0 shows none
    maxRows: 20, // (5) rows kept from the result
  });
}

/** Ask one question and print the plan, the rows and the answer. */
export async function main(model: ModelProvider, question = "Which city has the most people?") {
  const result = await createCityAnswerer(model).ask(question);
  console.log(`plan: ${JSON.stringify(result.plan)}`);
  console.log(`rows: ${JSON.stringify(result.rows)}`);
  console.log(`answer: ${result.answer}`);
  console.log(`attempts: ${result.attempts}`);
  return result;
}

/** The same for one JSON value: the model writes a JSONPath. */
export async function askJson(model: ModelProvider, question = "What does the bicycle cost?") {
  const qa = createJsonQuestionAnswerer({ value: { store: { bicycle: { price: 19 } } }, model });
  const result = await qa.ask(question);
  console.log(`path: ${result.path}`);
  console.log(`matches: ${JSON.stringify(result.matches)}`);
  return result;
}

/** Uses OPENAI_API_KEY; the test replays scripted replies instead. */
if (process.argv[1] === import.meta.filename) await main(createProviderFromModel("openai:gpt-4o-mini"));
