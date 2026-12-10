// Before (LangChain.js v1): a tool with a Zod schema, one field optional, for "Tool schemas" on
// docs/public-docs/get-started/migrate/from-langchain.md. Written for that page, not copied.
// Not run by Omega's CI and not type-checked: examples/docs/tsconfig.json excludes before/.
// API checked on 2026-09-26 against https://docs.langchain.com/oss/javascript/langchain/tools

import { tool } from "langchain";
import * as z from "zod";

export const searchDatabase = tool(
  ({ query, limit = 10 }) => `Found ${limit} results for '${query}'`,
  {
    name: "search_database",
    description: "Search the customer database for records matching the query.",
    schema: z.object({
      query: z.string().describe("Search terms to look for"),
      limit: z.number().int().optional().describe("Maximum number of results to return")
    })
  }
);
