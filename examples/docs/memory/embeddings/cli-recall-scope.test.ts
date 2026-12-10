// The "Semantic recall in the CLI" section of the Embeddings page must match where the default memory embedder is
// installed. Only the `omega` CLI's own process installs it (packages/cli/src/cli-main.ts, after the `agents` branch
// has returned). `omega agents` keeps an embedder-free store (packages/agent-harness/src/agents/memory-retrieval.ts) and
// its CLI never passes `memory.retrieval`. `omega dev` and `omega serve` run the project's code in a forked worker
// (packages/studio/src/worker/worker-main.ts), and no source in Studio, the agent server or Omega Agents installs
// one. So OMEGA_SEMANTIC_RECALL=1 reaches none of the three.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { test } from "node:test";

const root = new URL("../../../../", import.meta.url);
const read = (path: string): string => readFileSync(new URL(path, root), "utf8");
/** Non-test TypeScript sources under a repo-relative directory. */
function sources(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(new URL(`${dir}/`, root))) {
    const path = `${dir}/${name}`;
    if (statSync(new URL(path, root)).isDirectory()) out.push(...sources(path));
    else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name)) out.push(path);
  }
  return out;
}

test("only the omega CLI's own process installs the default memory embedder", () => {
  const cli = read("packages/cli/src/cli-main.ts");
  const main = cli.slice(cli.indexOf("export async function main("));
  const agents = main.indexOf('if (command === "agents")');
  const install = main.indexOf("installDefaultMemoryEmbedder(");
  assert.ok(agents >= 0 && install > agents, "the agents branch comes before the default embedder is installed");
  assert.match(main.slice(agents, install), /runOmegaAgentsCli\(.*\);\s*return;/, "and returns before it");
  assert.match(read("packages/agent-harness/src/agents/memory-retrieval.ts"), /STORE_OPTIONS = \{ embedder: null,/);
  assert.doesNotMatch(read("packages/agent-harness/src/agents/cli.ts"), /retrieval|OMEGA_SEMANTIC_RECALL/, "the agents CLI never opts in");
  // No source in the packages the project worker, the agent server or Omega Agents load installs one.
  for (const dir of ["packages/studio/src", "packages/agent-server/src", "packages/agent-harness/src"]) {
    for (const file of sources(dir)) {
      assert.doesNotMatch(read(file), /\b(?:installDefaultMemoryEmbedder|setDefaultMemoryEmbedderSource)\s*\(/, `${file} installs no default embedder`);
    }
  }
  assert.match(read("packages/cli/src/dev/dev-start.ts"), /StudioWorkerHost\.start\(/, "omega dev runs the project in that worker");
  assert.match(read("packages/agent-server/src/serve/agent-server.ts"), /StudioWorkerHost\.start\(/, "omega serve runs the project in that worker");
});

test("the Embeddings page excludes every place OMEGA_SEMANTIC_RECALL=1 does not reach", () => {
  const page = read("docs/public-docs/memory/embeddings.md");
  const start = page.indexOf("### Semantic recall in the CLI");
  assert.ok(start >= 0, "the section exists");
  const section = page.slice(start, page.indexOf("\n| Order", start));
  // Sentences end at a full stop followed by whitespace, so `memory.retrieval` stays inside its sentence.
  const sentences = section.split(/(?<=\.)\s+/);
  const claim = sentences.find((sentence) => sentence.includes("OMEGA_SEMANTIC_RECALL=1"));
  assert.ok(claim, "a sentence says what OMEGA_SEMANTIC_RECALL=1 turns on");
  for (const name of ["`omega agents`", "`omega dev`", "`omega serve`"]) {
    assert.ok(claim.includes(name), `that sentence names ${name}: ${claim}`);
  }
  // The names must sit in the exclusion, not merely appear: "and also for `omega agents` ..." would be false.
  const exclusion = claim.match(/\bbut not for (.*)$/s)?.[1] ?? "";
  for (const name of ["`omega agents`", "`omega dev`", "`omega serve`"]) {
    assert.ok(exclusion.includes(name), `${name} is in the "but not for" exclusion: ${claim}`);
  }
  assert.doesNotMatch(claim.slice(0, claim.length - exclusion.length), /`omega (?:agents|dev|serve)`/, "none of the three is named as covered");
  const agents = sentences.find((sentence) => /`omega agents` command always recalls lexically/.test(sentence));
  assert.ok(agents, "a sentence says the `omega agents` command always recalls lexically");
  assert.match(agents, /opts in through the \[`memory\.retrieval`\]/, "and that an application opts in through memory.retrieval");
  assert.doesNotMatch(section, /every `omega` command/, "no sentence claims every `omega` command");
});
