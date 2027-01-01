// Cuts the largest files of a chat's start at some of their modules.
//
// Node loads a file as a whole, and no key is read meanwhile. esbuild puts all modules that the same entries need into one file: of
// 2.8 MB for the runtime. A module that is loaded by itself somewhere gets a file of its own, together with what only it needs. So
// for the time of the build there is one more entry, which loads each module of CUTS. What esbuild writes for that entry is taken
// away again: nobody loads it, only the borders between the files stay.
//
// The order in which modules run stays the one of their imports. A file that is over the limit of bundle-chat-parts.mjs needs another
// cut: name a module here that leads to a good part of the file.
import { readFile, rm } from "node:fs/promises";
import path from "node:path";

export const CUTS = [
  // Keep the chat's eager runtime chunk under the 2.2 MB startup guard. These are reached by
  // workflow/evaluation features after the chat is ready, not by the boot screen.
  "core/dist/runtime.js",
  "core/dist/workflow-evals.js",
  "core/dist/learning.js",
  "core/dist/workflow.js",
  "cli/dist/chat/compact-summary-failure.js",
  "cli/dist/chat/clth-fusion-runner.js",
  "cli/dist/chat/tui/accepted-turn-memory.js",
  "cli/dist/chat/tui/live-controller.js",
  "cli/dist/chat/saved-workflows.js",
  "cli/dist/chat/saved-workflow-lane.js",
  "cli/dist/chat/tui/app-parts/core-workflow.js",
  "core/dist/model-http-fetch.js", // starts Node's network code: 20 ms by itself
  "core/dist/bedrock-provider.js",
  "core/dist/default-context-versions.js",
  "core/dist/remote-a2a-agent.js",
  "memory/dist/memory-operational-lesson-sweep.js",
  "memory/dist/memory-rerank-learned-v1.js",
  "cli/dist/chat/slash-command-composition.js",
  "cli/dist/chat/chat-autonomy-tools.js",
  "cli/dist/chat/orchestration-script-card.js",
  "cli/dist/chat/tui/run-status.js",
  "cli/dist/chat/tui/tool-call-preview.js",
  "cli/dist/chat/tui/use-fullscreen-transcript.js",
  "cli/dist/chat/tui/components/ApprovalOverlay.js",
  "cli/dist/chat/tui/components/FullscreenTranscript.js",
];
const NAME = "omega-chat-cuts";

function importLiteral(file) {
  return JSON.stringify(file).replace(
    /[<>/\u2028\u2029]/gu,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

export function chatCuts({ repoRoot, cuts = CUTS }) {
  const files = cuts.map((name) => path.join(repoRoot, "packages", ...name.split("/")));
  return {
    entryPoints: { [NAME]: `${NAME}:` },
    plugin: {
      name: NAME,
      setup(build) {
        build.onResolve({ filter: /^omega-chat-cuts:$/ }, () => ({ path: NAME, namespace: NAME }));
        build.onLoad({ filter: /.*/, namespace: NAME }, () => ({
          contents: `export const cuts = [${files.map((file) => `() => import(${importLiteral(file)})`).join(", ")}];`,
          loader: "js",
          resolveDir: repoRoot,
        }));
      },
    },
    /** Takes away what was written for the entry alone, from the disk and from esbuild's record. */
    async clean({ outputs }) {
      const [own] =
        Object.entries(outputs).find(([, { entryPoint }]) => entryPoint === `${NAME}:${NAME}`) ??
        [];
      if (own === undefined)
        throw new Error("the bundle was built without the entry of bundle-chat-cuts.mjs");
      const asked = outputs[own].imports
        .filter(({ kind }) => kind === "dynamic-import")
        .map(({ path: name }) => name);
      delete outputs[own];
      await rm(path.join(repoRoot, own));
      let count = 0;
      for (const name of new Set(asked)) {
        if (Object.values(outputs).some(({ imports }) => imports.some((one) => one.path === name)))
          continue; // others load it too
        const text = await readFile(path.join(repoRoot, name), "utf8");
        const code = text
          .replace(
            /\/\*[\s\S]*?\*\/|^\s*\/\/.*$|^import\s*(?:\{[^}]*\}\s*from\s*)?"[^"]+";$|^export\s*\{[^}]*\};?$/gmu,
            "",
          )
          .trim();
        if (code !== "")
          throw new Error(
            `${name} holds code of its own, so it cannot be taken away: review bundle-chat-cuts.mjs`,
          );
        delete outputs[name];
        await rm(path.join(repoRoot, name));
        count += 1;
      }
      return count;
    },
  };
}
