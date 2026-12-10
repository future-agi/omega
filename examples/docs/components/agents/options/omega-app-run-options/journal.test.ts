// `journal` on app.run: each task is journaled under its own runId, so a retry replays only its own calls.
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryOmegaDurableTaskJournalStore, agent, createOmega, createProviderFromModel, tool } from "@omega/core";
import { withReplay, type ReplayExchange } from "@omega/core/testing";
import { MODEL, answer, callTools } from "../../replies.ts";
import { main } from "./journal.ts";

const charge = (id: string): ReplayExchange => callTools([{ id: `call_${id}`, name: "charge_card", arguments: { amountUsd: 20 } }], id);

test("Bo's card is charged under his own runId, and Ada's retry replays her own charge", async () => {
  const exchanges = [charge("01"), answer("Charged 20 dollars.", "02"), charge("03"), answer("Charged 20 dollars.", "04"), charge("05"), answer("Charged 20 dollars.", "06")];
  const { result } = await withReplay({ exchanges }, main);

  assert.deepEqual(result.charged, ["ada: 20", "bo: 20"]);
  assert.deepEqual(result.bo.toolResults[0]!.content, { customer: "bo", charged: 20 });
  assert.equal(result.bo.toolResults[0]!.metadata?.replayed, undefined);
  assert.deepEqual(result.adaRetry.toolResults[0]!.content, { customer: "ada", charged: 20 });
  assert.equal(result.adaRetry.toolResults[0]!.metadata?.replayed, true);
});

test("without a journal of its own, every app.run uses the app's journal and its one runId, keyed by the run's ids: Bo's run charges his own card", async () => {
  const charged: string[] = [];
  const chargeCard = tool({
    name: "charge_card",
    description: "Charge the signed-in customer's card.",
    inputSchema: { amountUsd: "number" },
    execute: ({ amountUsd }: { amountUsd: number }, context) => {
      charged.push(`${context.userId}: ${amountUsd}`);
      return { customer: context.userId ?? "unknown", charged: amountUsd };
    }
  });
  const exchanges = [charge("01"), answer("Charged 20 dollars.", "02"), charge("03"), answer("Charged 20 dollars.", "04"), charge("05"), answer("Charged 20 dollars.", "06")];
  const { result } = await withReplay({ exchanges }, async () => {
    const app = createOmega({
      providers: [createProviderFromModel(MODEL)],
      agents: [agent({ id: "checkout", name: "Checkout", instructions: "Charge the card, then confirm.", model: MODEL, tools: [chargeCard] })],
      journal: { store: new InMemoryOmegaDurableTaskJournalStore(), runId: "checkout" }
    });
    const ada = await app.run("Charge 20 dollars.", { userId: "ada" });
    const bo = await app.run("Charge 20 dollars.", { userId: "bo" });
    const adaAgain = await app.run("Charge 20 dollars.", { userId: "ada" });
    return { ada, bo, adaAgain };
  });

  assert.deepEqual(charged, ["ada: 20", "bo: 20"]);
  assert.deepEqual(result.bo.toolResults[0]!.content, { customer: "bo", charged: 20 });
  assert.equal(result.bo.toolResults[0]!.metadata?.replayed, undefined);
  // Runs with the same ids share the app's entries: Ada's next run replays her charge, even for another order.
  assert.deepEqual(result.adaAgain.toolResults[0]!.content, { customer: "ada", charged: 20 });
  assert.equal(result.adaAgain.toolResults[0]!.metadata?.replayed, true);
});

test("app.session() refuses a journal; session.run takes one", async () => {
  const app = createOmega({ agents: [agent({ id: "checkout", name: "Checkout", instructions: "Confirm." })] });
  const journal = { store: new InMemoryOmegaDurableTaskJournalStore(), runId: "order-A-1042" };
  assert.throws(() => app.session({ userId: "ada", journal } as Parameters<typeof app.session>[0]), {
    name: "TypeError",
    message: "app.session() does not take a journal: a journal belongs to one task. Pass it to session.run(input, { journal }) instead."
  });
  const output = await app.session({ userId: "ada" }).run("Hi", { journal });
  assert.equal(output.agentId, "checkout");
});
