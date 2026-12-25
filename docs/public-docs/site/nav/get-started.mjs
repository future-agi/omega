/** @module nav/get-started: the Get started tab (spec 2.3, amendment A4 E3). */
import { tab, under } from "./_lib.mjs";

export const GET_STARTED = tab("Get started", [
  {
    title: "Start here",
    items: [
      { page: "index", title: "Overview" },
      { page: "get-started/index", title: "Get started" },
      ...under("get-started/", ["start", "installation", "quickstart-npm", "quickstart", "use-cases", "first-real-model", "project-structure", "ways-to-run", "see-your-run", "cli", "why-omega"])
    ]
  },
  { title: "Learning path", items: ["get-started/learning-path"] },
  { title: "Coding agents", items: ["get-started/coding-agents", "get-started/*"] },
  {
    title: "Coming from another framework",
    items: under("get-started/migrate/", [
      ["from-langchain", "From LangChain"],
      ["from-langgraph", "From LangGraph"],
      ["from-langgraph-persistence", "From LangGraph: persistence"],
      ["from-openai-agents-sdk", "From the OpenAI Agents SDK"],
      ["from-mastra", "From Mastra"],
      ["from-vercel-ai-sdk", "From the Vercel AI SDK"],
      ["from-genkit", "From Genkit"],
      ["from-crewai", "From CrewAI"],
      ["from-google-adk", "From Google ADK"],
      ["memory-from-mem0-and-others", "Memory from Mem0"],
      ["memory-from-zep-letta-and-others", "Memory from Zep, Letta and others"],
      "*"
    ])
  }
]);
