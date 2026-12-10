// The context-engineering page, live: skills reach a real model only for the agents that list them.
// The skill asks for a marker word the model would never add by itself, so the answer shows whether
// the skill's instructions were in the request.
//
//   OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/path/key.json \
//     node --import tsx --test examples/docs/components/context-engineering/skills.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { agent, createOmega, defineSkill, SkillRegistry } from "@omega/core";
import { liveLog, liveModel, liveText } from "../../_shared/live-model.ts";

const live = liveModel();

test("a listed skill's instructions shape a real model's answer; an empty list keeps them out", { skip: live.skip }, async () => {
  const skills = new SkillRegistry().register(defineSkill({
    name: "radio-style",
    version: "1.0.0",
    description: "Radio voice procedure.",
    instructions: "End every answer with the single word OVER in capitals."
  }));
  const travel = { instructions: "You answer travel questions in one sentence.", model: live.id! };
  const app = createOmega({
    providers: [live.provider!],
    skills,
    agents: [
      agent({ ...travel, id: "radio", name: "Radio", skills: ["radio-style"] }),
      agent({ ...travel, id: "plain", name: "Plain", skills: [] })
    ]
  });
  const question = "Which city is the capital of Portugal?";
  const radio = liveText((await app.run("radio", question)).content);
  const plain = liveText((await app.run("plain", question)).content);
  liveLog(`model: ${live.label}`);
  liveLog(`radio (skills: radio-style): ${radio}`);
  liveLog(`plain (skills: []):          ${plain}`);
  assert.match(radio, /OVER\W*$/);
  assert.doesNotMatch(plain, /\bOVER\b/);
});
