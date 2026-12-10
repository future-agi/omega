// The short-term-memory page, live: a session that carries the conversation with `history`, on a real
// model. The second answer can only be right if the first turn reached the model again.
//
//   OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/path/key.json \
//     node --import tsx --test examples/docs/components/short-term-memory/short-term-memory.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { agent, createOmega, type Message } from "@omega/core";
import { liveLog, liveModel, liveText } from "../../_shared/live-model.ts";

const live = liveModel();

test("a real model answers the second question from the first turn", { skip: live.skip }, async () => {
  const app = createOmega({
    providers: [live.provider!],
    agents: [agent({ name: "Trip helper", instructions: "Answer in one sentence.", model: live.id! })]
  });
  const chat = app.session({ id: "trip-1", userId: "traveller-1" });
  let history: Message[] = [];
  const answers: string[] = [];
  for (const question of ["My flight to Lisbon leaves at 07:40.", "When does my flight leave?"]) {
    const result = await chat.run(question, { history });
    history = result.messages.filter((message) => message.role !== "system");
    answers.push(liveText(result.content));
    liveLog(`user: ${question}`);
    liveLog(`assistant: ${result.content}`);
  }
  liveLog(`model: ${live.label}; session ${chat.id} carries ${history.length} messages`);
  assert.match(answers[1]!, /7:40/);
  assert.equal(history.length, 4);
});

test("without history the same session cannot answer", { skip: live.skip }, async () => {
  const app = createOmega({
    providers: [live.provider!],
    agents: [agent({ name: "Trip helper", instructions: "Answer in one sentence. If you do not know, say so.", model: live.id! })]
  });
  const chat = app.session({ id: "trip-2", userId: "traveller-1" });
  await chat.run("My flight to Lisbon leaves at 07:40.");
  const second = await chat.run("When does my flight leave?");
  liveLog(`no history: ${second.content}`);
  assert.doesNotMatch(liveText(second.content), /7:40/);
});
