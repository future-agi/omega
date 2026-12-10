// The recorded replies behind the model-passes example: one OpenAI Responses turn per pass, in the
// order the cascade asks. Used by the example's test and output script.
import { MODELS } from "../../_shared/models.ts";
import { replyExchange } from "@omega/core/testing";

const reply = (id: string, body: unknown, pass: string) =>
  replyExchange(
    MODELS.openai,
    { id, text: JSON.stringify(body) },
    { userIncludes: [`${pass} pass`] }
  );

export const MODEL_PASS_REPLIES = [
  reply(
    "01",
    { entities: [{ name: "twice daily" }, { name: "Zephyr Holdings" }, { name: "steering board" }] },
    "CANDIDATE"
  ),
  reply(
    "02",
    { types: [{ name: "steering board", typeId: "committee" }, { name: "steering board", typeId: "thing" }] },
    "TYPING"
  ),
  reply(
    "03",
    {
      relations: [
        { subject: "ZX-4410", predicate: "requires", object: "placebo group" },
        { subject: "Zephyr Holdings", predicate: "requires", object: "placebo group" }
      ]
    },
    "RELATION"
  )
];
