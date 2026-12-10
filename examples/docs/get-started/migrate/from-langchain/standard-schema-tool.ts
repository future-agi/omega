// "Migrate from LangChain": a tool that keeps its Zod schema, passed as `schema`.
import { tool } from "@omega/core";
import { z } from "zod";

const searchDatabase = tool({
  name: "search_database",
  description: "Search the customer database for records matching the query.",
  schema: z.object({
    query: z.string().describe("Search terms to look for"),
    limit: z.number().int().optional().describe("Maximum number of results to return")
  }),
  execute: ({ query, limit = 10 }) => `Found ${limit} results for '${query}'`
});

export { searchDatabase };
