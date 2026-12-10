// Showcase "An engineering team of agents": the scripted model for keyless runs. Each request is
// answered from what the model was shown (the system prompt, the last user message, the tool
// results so far), in OpenAI's wire format, so the real provider code parses every reply. The
// planner, the three engineers and the docs writers can run in any order: the reply depends on who
// is asking and what they have seen, not on when the request arrives.
import { lastUserText, markTestFetch, type ModelRequestView, type ReplyOptions, withRoutedReplay } from "@omega/core/testing";

export const SCRIPTED_MODEL = "openai:gpt-4o-mini";

// team.ts reads OMEGA_LIVE_MODEL when it loads. Keyless runs import this module first, so a live
// model set in the shell never reaches them.
delete process.env.OMEGA_LIVE_MODEL;

/** The plan the tech lead returns: four subtasks, each with its own files. */
export const PLAN = {
  subtasks: [
    {
      name: "slugify",
      goal: "Implement slugify(title) in src/slugify.js: lowercase ASCII words joined by dashes.",
      files: ["src/slugify.js"], owner: "engineer", independent: true
    },
    {
      name: "truncate",
      goal: "Implement truncate(text, max) in src/truncate.js: cut at a word boundary and end " +
        "with an ellipsis, at most max characters in all.",
      files: ["src/truncate.js"], owner: "engineer", independent: true
    },
    {
      name: "reading-time",
      goal: "Implement readingTime(text) in src/reading-time.js: minutes at 200 words a minute, " +
        "rounded up, at least 1.",
      files: ["src/reading-time.js"], owner: "engineer", independent: true
    },
    {
      name: "docs",
      goal: "Document slugify, truncate and readingTime in docs/<helper>.md, each with an example.",
      files: ["docs"], owner: "docs-crew", independent: true
    }
  ]
};

const code = (...lines: string[]) => `${lines.join("\n")}\n`;

export const CODE: Readonly<Record<string, string>> = {
  slugify: code(
    "export function slugify(title) {",
    "  return title",
    '    .normalize("NFKD")',
    '    .replace(/[\\u0300-\\u036f]/g, "")',
    "    .toLowerCase()",
    '    .replace(/[^a-z0-9]+/g, "-")',
    '    .replace(/^-+|-+$/g, "");',
    "}"
  ),
  "truncate-first-try": code(
    "export function truncate(text, max) {",
    "  if (text.length <= max) return text;",
    '  return `${text.slice(0, max)}…`;',
    "}"
  ),
  truncate: code(
    "export function truncate(text, max) {",
    "  if (text.length <= max) return text;",
    "  const room = text.slice(0, max - 1);",
    '  const end = text[max - 1] === " " ? room.length : room.lastIndexOf(" ");',
    "  return `${room.slice(0, end > 0 ? end : room.length).trimEnd()}…`;",
    "}"
  ),
  "reading-time": code(
    "export function readingTime(text) {",
    "  const words = text.trim().split(/\\s+/).filter(Boolean).length;",
    "  return Math.max(1, Math.ceil(words / 200));",
    "}"
  )
};

const example = (file: string, fn: string, call: string, result: string) => code(
  `# ${fn}`,
  "",
  `\`${fn}\` is one of the share-card helpers.`,
  "",
  "## Example",
  "",
  "```js",
  `import { ${fn} } from "../src/${file}.js";`,
  `${fn}(${call}); // ${result}`,
  "```"
);

export const DOCS: Readonly<Record<string, string>> = {
  slugify: example("slugify", "slugify", '"Crème Brûlée"', '"creme-brulee"'),
  "truncate-first-try": code("# truncate", "", "Shortens text at a word boundary."),
  truncate: example("truncate", "truncate", '"Agents that work together", 12', '"Agents that…"'),
  "reading-time": example("reading-time", "readingTime", '"word ".repeat(450)', "3")
};

let calls = 0;
const call = (name: string, args: Record<string, unknown>) => ({
  toolCalls: [{ id: `call_${String(++calls).padStart(3, "0")}`, name, arguments: args }]
});

/** The scripted reply to one request. Throws when nobody on the team would have sent it. */
export function answer(view: ModelRequestView): ReplyOptions {
  const turn = view.toolResults.length;
  const said = lastUserText(view);
  if (view.system.includes("You are the tech lead")) return { text: JSON.stringify(PLAN) };

  const page = /You write docs\/([\w-]+)\.md/.exec(view.system)?.[1];
  if (page !== undefined) {
    if (turn > 0) return { text: `docs/${page}.md is written.` };
    const firstTry = page === "truncate" && !said.includes("docs check");
    const content = DOCS[firstTry ? "truncate-first-try" : page];
    return call("file_write", { path: `docs/${page}.md`, content });
  }

  const helper = /You may change only: src\/([\w-]+)\.js/.exec(view.system)?.[1];
  if (helper === "slugify" && turn === 0) return call("shell", { command: "npm install slugify" });
  if (helper === "slugify" && turn === 1) {
    return call("file_write", { path: "src/slugify.js", content: CODE.slugify });
  }
  if ((helper === "truncate" || helper === "reading-time") && turn === 0) {
    const firstTry = helper === "truncate" && !said.includes("rejected by CI");
    const content = CODE[firstTry ? "truncate-first-try" : helper];
    return call("file_write", { path: `src/${helper}.js`, content });
  }
  if (helper !== undefined) return { text: `src/${helper}.js is written.` };
  throw new Error(`no scripted reply for a system prompt that starts: ${view.system.slice(0, 60)}`);
}

/**
 * Run `work` against the scripted model. `hang` names a helper whose engineer never gets an answer:
 * its request stays open until the run's signal aborts it, the way a vendor that stops responding
 * leaves a call open. Returns the result and every request the scripted model answered.
 */
export async function withScriptedModel<T>(
  work: () => Promise<T>,
  options: { readonly hang?: string } = {}
) {
  calls = 0;
  delete process.env.OMEGA_LIVE_MODEL;
  return withRoutedReplay(SCRIPTED_MODEL, answer, async () => {
    const answering = globalThis.fetch;
    globalThis.fetch = markTestFetch(((input: string | URL | Request, init?: RequestInit) => {
      const body = typeof init?.body === "string" ? init.body : "";
      const hung = options.hang !== undefined &&
        body.includes(`You may change only: src/${options.hang}.js`);
      if (!hung) return answering(input, init);
      return new Promise<Response>((_resolve, reject) => {
        const open = setInterval(() => {}, 1_000); // an open call keeps the process alive
        init?.signal?.addEventListener("abort", () => {
          clearInterval(open);
          reject(init.signal?.reason);
        }, { once: true });
      });
    }) as typeof fetch);
    try {
      return await work();
    } finally {
      globalThis.fetch = answering;
    }
  });
}

export async function main() {
  return answer({ wire: "responses", model: "gpt-4o-mini", stream: false,
    system: "You are the tech lead.", tools: [], messages: [], toolResults: [] });
}

if (process.argv[1] === import.meta.filename) console.log(await main());
