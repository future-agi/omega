// Before (LangGraph.js v1): the quickstart calculator agent as a graph (llmCall, toolNode and a
// conditional edge between them), for "Port a working agent" on
// docs/public-docs/get-started/migrate/from-langgraph.md. Written for that page, not copied.
// Not run by Omega's CI and not type-checked: examples/docs/tsconfig.json excludes before/.
// API checked on 2026-09-26 against https://docs.langchain.com/oss/javascript/langgraph/quickstart

import { AIMessage, HumanMessage, SystemMessage, ToolMessage } from "@langchain/core/messages";
import { tool } from "@langchain/core/tools";
import {
  END,
  MessagesValue,
  ReducedValue,
  START,
  StateGraph,
  StateSchema,
  type GraphNode
} from "@langchain/langgraph";
import { ChatOpenAI } from "@langchain/openai";
import * as z from "zod";

const numbers = z.object({
  a: z.number().describe("First number"),
  b: z.number().describe("Second number")
});
const arithmetic = (name: string, description: string, op: (a: number, b: number) => number) =>
  tool(({ a, b }) => op(a, b), { name, description, schema: numbers });

const tools = [
  arithmetic("add", "Add two numbers", (a, b) => a + b),
  arithmetic("multiply", "Multiply two numbers", (a, b) => a * b),
  arithmetic("divide", "Divide two numbers", (a, b) => a / b)
];
const toolsByName = Object.fromEntries(tools.map((t) => [t.name, t]));
const model = new ChatOpenAI({ model: "gpt-4o-mini", temperature: 0 }).bindTools(tools);

const State = new StateSchema({
  messages: MessagesValue,
  llmCalls: new ReducedValue(z.number().default(0), { reducer: (x, y) => x + y })
});

const llmCall: GraphNode<typeof State> = async (state) => {
  const response = await model.invoke([
    new SystemMessage(
      "You are a helpful assistant tasked with performing arithmetic on a set of inputs."
    ),
    ...state.messages
  ]);
  return { messages: [response], llmCalls: 1 };
};

const toolNode: GraphNode<typeof State> = async (state) => {
  const last = state.messages.at(-1);
  if (!last || !AIMessage.isInstance(last)) return { messages: [] };
  const results: ToolMessage[] = [];
  for (const call of last.tool_calls ?? []) results.push(await toolsByName[call.name].invoke(call));
  return { messages: results };
};

export async function main() {
  const agent = new StateGraph(State)
    .addNode("llmCall", llmCall)
    .addNode("toolNode", toolNode)
    .addEdge(START, "llmCall")
    .addConditionalEdges("llmCall", (state) => {
      const last = state.messages.at(-1);
      return last && AIMessage.isInstance(last) && last.tool_calls?.length ? "toolNode" : END;
    }, ["toolNode", END])
    .addEdge("toolNode", "llmCall")
    .compile();

  const result = await agent.invoke({ messages: [new HumanMessage("Add 3 and 4.")] });
  console.log(`[answer] ${result.messages.at(-1)?.text}`);
  console.log(`llmCalls: ${result.llmCalls}`);
  return result;
}
