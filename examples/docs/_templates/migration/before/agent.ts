// Template: the "Before" tab of a migration page, the other framework's code (here LangChain JS).
// Shown for comparison only: the snippet runner and docs:typecheck skip every before/ directory,
// and the page labels it "Not run by Omega's CI". Keep it the same task as after.ts.
import { createAgent, tool } from "langchain";
import * as z from "zod";

const add = tool(({ a, b }) => a + b, {
  name: "add",
  description: "Add two numbers.",
  schema: z.object({ a: z.number(), b: z.number() })
});

const agent = createAgent({
  model: "openai:gpt-4o-mini",
  tools: [add],
  systemPrompt: "Use the add tool."
});

const result = await agent.invoke({ messages: [{ role: "user", content: "What is 27 + 15?" }] });
console.log(result.messages.at(-1)?.content);
