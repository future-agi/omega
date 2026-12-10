/**
 * @module nav/examples: the Examples tab (spec 2.7). The cookbook's recipes sit in eight collapsed
 * ranges, A-H; each range is a list of per-number globs (`recipes`), since a glob cannot express a
 * numeric range. The "Developer guide" group holds the `docs/developer-guide` chapters, rendered as
 * `tutorials/*` until S1b removes that INCLUDE, and its README, which renders as `tutorials/index`: it
 * sits there, not first in the tab, so the Examples tab opens on a tutorial rather than on the guide.
 * "Showcases" holds the multi-agent showcase pages, each a complete scenario with its tested example.
 */
import { recipes, tab, under } from "./_lib.mjs";

export const EXAMPLES = tab("Examples", [
  {
    title: "Tutorials",
    items: [
      // The beginner tutorial first, so the Examples tab opens on it; then the hub's groups
      // (get-started/use-cases.md): agents that work together, knowledge and data, tools and
      // people, production.
      ...under("tutorials/", ["chatbot-with-memory"]),
      ...under("tutorials/", ["supervisor-team", "plan-and-execute", "support-desk", "research-assistant", "coding-agent", "terminal-agent"]),
      ...under("tutorials/", ["document-qa", "extract-documents", "summarize-feedback", "sql-analyst", "data-analyst"]),
      ...under("tutorials/", ["approval-workflow", "inbox-assistant", "agent-skills", "browse-the-web", "computer-use", "web-chat-app", "voice-agent"]),
      ...under("tutorials/", ["guard-a-support-agent", "ship-to-production", "share-your-agent"]),
      { title: "Developer guide", items: [{ page: "tutorials/index", title: "Overview" }, "tutorials/*"] }
    ]
  },
  {
    title: "Showcases",
    items: [
      { page: "showcases/index", title: "Overview" },
      ...under("showcases/", ["engineering-team", "support-org", "research-society", "self-improving-agent", "*"])
    ]
  },
  {
    title: "Cookbook",
    items: [
      { page: "cookbook/index", title: "All recipes" },
      { title: "A · First agents and models", items: recipes("01", "11") },
      { title: "B · Tools and safety", items: recipes("12", "22") },
      { title: "C · Memory", items: recipes("23", "34") },
      { title: "D · Workflows and run records", items: recipes("35", "44") },
      { title: "E · Multi-agent", items: recipes("45", "53") },
      { title: "F · Evals, tracing and gated changes", items: recipes("54", "61") },
      { title: "G · Channels, voice and robotics", items: recipes("62", "68") },
      { title: "H · Interop and deploy", items: recipes("69", "75") },
      "cookbook/*"
    ]
  }
]);
