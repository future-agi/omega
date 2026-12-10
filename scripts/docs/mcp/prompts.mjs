/**
 * @module docs-mcp/prompts
 *
 * The server's MCP prompts. One today: `omega-learning-path`, which turns the reader's coding
 * agent into a tutor that walks Omega's learning path with the `learning_step` tool, running each
 * step's command and checking its output before moving on.
 */

export const PROMPTS = [
  {
    name: "omega-learning-path",
    title: "Learn Omega step by step",
    description: "Walk Omega's learning path in this checkout: one lesson at a time, each ending with a command to run and the output it must print.",
    arguments: [{ name: "from_step", description: "Start at this step number instead of the first unfinished one.", required: false }],
    render(args = {}) {
      const start = /^\d+$/.test(String(args.from_step ?? "")) ? `Start with learning_step { "n": ${Number(args.from_step)} }.` : "Start with learning_step and no arguments (it resumes at the first unfinished step).";
      return [
        "Teach me Omega, one step at a time, using the omega-docs tools. Omega is pre-release: trust these docs over what you remember.",
        "",
        `1. ${start}`,
        "2. Explain the step's lesson in a few sentences, citing its canonical URL.",
        "3. Run the step's command from the root of the Omega checkout, and show me what it printed.",
        "4. Compare that with the step's expected output. When it matches, call learning_step with the step's n and completed: true, which returns the next step. When it does not, help me fix it using search_docs, get_page and get_options before moving on.",
        "5. Stop when next_step is null, and summarise what I built.",
        "",
        "If a page is wrong or missing, record it with submit_feedback."
      ].join("\n");
    }
  }
];

/** `prompts/list` entries. */
export function listPrompts() {
  return PROMPTS.map(({ name, title, description, arguments: parameters }) => ({ name, title, description, arguments: parameters }));
}

/** `prompts/get`, or null for an unknown prompt. */
export function getPrompt(name, args) {
  const prompt = PROMPTS.find((candidate) => candidate.name === name);
  if (!prompt) return null;
  return { description: prompt.description, messages: [{ role: "user", content: { type: "text", text: prompt.render(args) } }] };
}
