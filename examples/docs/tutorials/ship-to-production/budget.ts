// Ship to production, step 3: cap what one conversation may spend, and answer the customer politely
// when a run would go over the cap.
import {
  OmegaSpendBudgetExceededError,
  knownModelPrice,
  type OmegaSpendBudgetPolicy
} from "@future-agi/omega-core";
import { createDesk, deskModel } from "./desk.ts";

// Your vendor's price per million tokens. These numbers are placeholders, not any vendor's rates.
const YOUR_PRICE = { inputPerMillionUsd: 5, outputPerMillionUsd: 20 };

export function deskBudget(model = deskModel()): OmegaSpendBudgetPolicy {
  return {
    maxRunUsd: 0.05, // (1)
    reserveOutputTokens: 256, // (2)
    ...(model.startsWith("vertex:") && knownModelPrice(model) ? {} : { priceTable: { [model]: YOUR_PRICE } }) // (3)
  };
}

export async function answer(question: string, spendBudget = deskBudget()) {
  const app = createDesk({ spendBudget });
  try {
    const result = await app.run(question);
    return { reply: String(result.content), costUsd: result.usage?.costUsd ?? 0 };
  } catch (error) {
    if (!(error instanceof OmegaSpendBudgetExceededError)) throw error;
    const reply = "Sorry, I can't finish this one. A person will follow up.";
    return { reply, refused: error.dimension }; // (4)
  }
}

export async function main() {
  const budget = deskBudget();
  const tight = { ...budget, maxRunUsd: 0.01 };
  for (const [question, cap] of [
    ["Where is my order C-300?", budget],
    ["Please refund order A-100.", tight]
  ] as const) {
    const outcome = await answer(question, cap);
    const how = "refused" in outcome
      ? `refused a model call (${outcome.refused})`
      : `answered for $${outcome.costUsd.toFixed(6)}`;
    console.log(`${question}\n  cap $${cap.maxRunUsd}: ${how}\n  reply: ${outcome.reply}`);
  }
}
