/**
 * @module emit/_summaries
 *
 * Authored one-sentence summaries for the llms index leads of pages that have no opening
 * paragraph between their H1 and their first H2, where the first prose sentence further down
 * does not say what the page is for. The pages are sources included from outside
 * docs/public-docs (build.mjs `INCLUDES`) and cited by line elsewhere, so their summaries live
 * here rather than in the sources. Keyed by page slug; a test checks every slug is built and
 * still lacks an opening paragraph.
 */

export const LEAD_SUMMARIES = {
  "tutorials/01-quickstart": "Build the checkout, then create and run a first agent with the keyless echo model and read what the run returns.",
  "tutorials/02-memory": "Turn on memory for an agent with a memory policy, since a `MemoryStore` on its own stores nothing, and choose a store and scopes for each user.",
  "tutorials/03-tools": "Give an agent a tool, with its name, description, input schema and code, then test it without a model and read the results a run records.",
  "tutorials/05-harness": "Run an agent against a task corpus through the one-function agent contract, and read the attempt record of each task.",
  "contributing/open-core-boundary": "What the public Omega repository and the private product repository each own, and the one-way rule that the product may depend on Omega while Omega does not depend on the product.",
  "contributing/security": "Report a vulnerability in private through GitHub vulnerability reporting or by email, and see the supported versions and the known limits that are not vulnerabilities.",
  "contributing/adr/0001-language-and-runtime-backbone": "Omega is TypeScript-first, with a language-neutral `AgentSpec` JSON backbone that other SDKs and compatible services can implement."
};
