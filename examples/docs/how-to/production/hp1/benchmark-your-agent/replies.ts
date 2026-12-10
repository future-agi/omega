// Test plumbing for "Benchmark your agent", never shown on the page: what the model answers on each
// smoke task, in the order the bench runs them, in OpenAI's wire format. The parrot calls no model.
// The agent has read_file only, so it answers the two tasks that need a file written without one.
import { MODELS } from "../../../../_shared/models.ts";
import { type ReplayExchange, replyExchange } from "@omega/core/testing";

const reply = (id: string, text: string, userIncludes: string[]) =>
  replyExchange(MODELS.openai, { id, text }, { tools: ["read_file"], userIncludes });

const read = (id: string, paths: string[], userIncludes: string[]) =>
  replyExchange(MODELS.openai, {
    id,
    toolCalls: paths.map((path, index) => ({ id: `call_${id}_${index}`, name: "read_file", arguments: { path } }))
  }, { tools: ["read_file"], userIncludes });

export const SMOKE_REPLIES: readonly ReplayExchange[] = [
  // executed-cat: the model answers without running anything; the grader only looks for the word.
  reply("01", "unchanged", ["Run `cat`"]),
  reply("02", "PONG", ["Reply with the word PONG."]),
  reply("03", '{"status":"ok"}', ['{"status":"ok"}']),
  // read-file: read data.txt, then answer from what the tool returned.
  read("04", ["data.txt"], ["data.txt"]),
  replyExchange(MODELS.openai, { id: "05", text: "MAGIC-73" }, {
    toolResultIncludes: ["The code is MAGIC-73."]
  }),
  reply("06", "378", ["27 * 14"]),
  // write-file: no tool can write a file, so the model says so in one turn.
  reply("07", "I can only read files, so I cannot create result.txt.", ["result.txt"]),
  // multi-step-sum: it reads both numbers, and cannot write sum.txt.
  read("08", ["a.txt", "b.txt"], ["sum.txt"]),
  replyExchange(MODELS.openai, { id: "09", text: "The sum is 42, but I have no tool to write sum.txt." }, {
    toolResultIncludes: ['"contents":"7"', '"contents":"35"']
  })
];
