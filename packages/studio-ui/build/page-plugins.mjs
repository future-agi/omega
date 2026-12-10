// esbuild plugins the Studio page build uses.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

/**
 * The client barrel (@omega/studio-protocol/client) re-exports the script-run validators, and a module that is both
 * re-exported by a barrel and dynamically imported stays in the page's first load (esbuild reaches it through the
 * barrel). The page never reads those re-exports; StudioClient loads the validators itself, on the first recorded run.
 * This resolves the barrel's own `export * from "../script-run.js"` to an empty module so that dynamic import is the
 * validators' only way in. A page source that starts to import a script-run name from the barrel fails the build with
 * "No matching export".
 */
export const scriptRunBarrelPlugin = {
  name: "studio-script-run-barrel",
  setup(build) {
    build.onResolve({ filter: /^(?:\.\.\/(?:script-run|script-approvals|approvals|prompts|history|memory|interrupt|receipt|subagents|run-evaluation|run-share)\.js|\.\/approvals\.js)$/ }, (args) =>
      /[\\/]studio-protocol[\\/]dist[\\/]client[\\/]index\.js$/.test(args.importer) && args.kind === "import-statement"
        ? { path: `barrel-stub:${args.path}`, namespace: "studio-script-run-barrel" }
        : undefined);
    build.onLoad({ filter: /.*/, namespace: "studio-script-run-barrel" }, () => ({ contents: "export {};", loader: "js" }));
  }
};

/**
 * Two vendor tables the page never reads stay in its chunks because their builder calls carry no pure mark: @lezer/highlight's
 * `classHighlighter` (the page styles code with its own highlight styles) and d3-interpolate's `rgbBasis` and `rgbBasisClosed`
 * (the page animates with other interpolators). Each is marked pure, so esbuild drops it only when nothing reads it. The build
 * fails if a file no longer holds the call, so another version of the package is looked at again.
 */
const VENDOR_PURE_CALLS = [
  { file: /[\\/]@lezer[\\/]highlight[\\/]dist[\\/]index\.js$/, call: /^(const classHighlighter = )(tagHighlighter\(\[[\s\S]*?\n\]\));$/m, count: 1 },
  { file: /[\\/]d3-interpolate[\\/]src[\\/]rgb\.js$/, call: /^(export var rgb(?:Basis|BasisClosed) = )(rgbSpline\(\w+\));$/gm, count: 2 }
];

export const pureVendorTables = {
  name: "studio-pure-vendor-tables",
  setup(build) {
    for (const { file, call, count } of VENDOR_PURE_CALLS) {
      build.onLoad({ filter: file }, (args) => {
        let found = 0;
        const contents = readFileSync(args.path, "utf8").replace(call, (_, head, body) => { found += 1; return `${head}/* @__PURE__ */ (() => ${body})();`; });
        if (found !== count) throw new Error(`${args.path}: ${found} vendor table calls to mark pure, not ${count}`);
        return { contents, loader: "js" };
      });
    }
    // @dagrejs/dagre's ESM bundle registers unused weighted-graph algorithms (bellmanFord, dijkstra, dijkstraAll,
    // floydWarshall, prim, shortestPaths) on its internal graphlib.alg namespace via top-level defineProperty, keeping
    // them in the bundle although src/graph/layout.ts only uses Graph and layout.
    build.onLoad({ filter: /[\\/]@dagrejs[\\/]dagre[\\/]dist[\\/]dagre\.esm\.js$/ }, (args) => {
      const source = readFileSync(args.path, "utf8");
      const alg = "Se(H,{CycleException:()=>K,bellmanFord:()=>Me,components:()=>Xn,dijkstra:()=>J,dijkstraAll:()=>qn,findCycles:()=>$n,floydWarshall:()=>Jn,isAcyclic:()=>Qn,postorder:()=>et,preorder:()=>nt,prim:()=>tt,shortestPaths:()=>rt,tarjan:()=>Fe,topsort:()=>Ae});";
      const kept = "Se(H,{CycleException:()=>K,components:()=>Xn,findCycles:()=>$n,isAcyclic:()=>Qn,postorder:()=>et,preorder:()=>nt,tarjan:()=>Fe,topsort:()=>Ae});";
      if (!source.includes(alg)) throw new Error(`${args.path}: unexpected @dagrejs/dagre alg namespace`);
      return { contents: source.replace(alg, kept), loader: "js" };
    });
  }
};

/**
 * StudioClient is a class, so esbuild keeps every method with the parsers it calls, though the page calls only some. These
 * are methods no page source calls (the prompt registry, run stats, approvals, script-run/project-memory admin helpers, a
 * single local deployment): the build cuts them from the page's copy of the client, and drops parsers only they reached.
 * Each must be found once in the class, and the build fails when a page source reads one (`.name`), so a page that starts
 * to call one lists it here no more. The package's own client is not changed.
 */
export const PRUNED_CLIENT_METHODS = [
  "listPrompts", "listPromptVersions", "getPromptVersion", "listPromptTags", "getPromptTag", "createPromptVersion",
  "setPromptTag", "deletePromptTag", "getPrompts", "getRunStats", "listApprovals", "getApproval",
  "decideApproval", "getLocalDeployment",
  "resolveInterrupts", "entrySubgraphs", "eraseDeploymentData", "queryThreadHistory", "getRunFile",
  "listProjectMemoryRecords", "listProjectMemoryBlocks", "eraseProjectMemory",
  "getStoreItem", "putRunStoreItem", "deleteRunStoreItem",
  "pauseRun", "resumePaused", "runState", "listThreadSubgraphCheckpoints",
  "seedThread", "updatePreset", "streamThread",
  "recordScriptRun", "appendScriptRunEvent", "listScriptRuns", "getScriptRun", "listScriptRunEvents",
  "registerScriptApproval", "awaitScriptApproval", "decideScriptApproval", "withdrawScriptApproval"
];

/**
 * Acyclic dynamic imports inside already-lazy workspace/drawer chunks that do not use importChunk retry or vendor
 * editors/canvas (@xyflow, @dagrejs, @codemirror). Keeping each as a separate esbuild split entry fragments shared
 * helpers into dozens of tiny chunks and adds significant gzip framing overhead; folding them into their parent lazy
 * chunk keeps the page's initial load unchanged while reclaiming bundle size.
 */
export const INLINED_WORKSPACE_SUBCHUNKS = {
  "src/inspector/StepView.tsx": ["../threads/stored-child.js"],
  "src/events/RawEvents.tsx": ["./EventStream.js"],
  "src/runs/RunsSheet.tsx": ["./RunBranchNames.js"],
  "src/app/EntryView.tsx": ["../calls/TimingView.js"],
  "src/story/read-turn-loader.ts": ["./read-turn.js"],
  "src/chat/AskSteerAction.tsx": ["./AskSteerBox.js"],
  "src/chat/Composer.tsx": ["./ChatStop.js"],
  "src/calls/trace-menu.ts": ["./TraceDrawer.js"],
  "src/team/turn-team-loader.ts": ["./turn-team.js"],
  "src/story/StoryColumn.tsx": ["../annotation-queues/ReviewSummary.js"],
  "src/chat/Transcript.tsx": ["../annotation-queues/ReviewSummary.js"],
  "src/app/EntryScreen.tsx": ["../calls/RunTraceScreen.js"],
  "src/threads/ThreadRow.tsx": ["./ThreadMetadata.js"],
  "src/story/AnswerView.tsx": ["../render/AnswerFiles.js"],
  "src/app/workspace-actions.tsx": ["../share/ShareSheet.js", "../datasets/DatasetsSheet.js", "../runs/RunManySheet.js", "../schemas/SchemasSheet.js"],
  "src/datasets/DatasetsLink.tsx": ["./DatasetsSheet.js"],
  "src/receipts/AuditDrawer.tsx": ["../evaluators/RunFeedback.js"],
  "src/fork/LineageNote.tsx": ["../compare/RunCompare.js"],
  "src/compare/compare-drawer.tsx": ["./CompareDrawer.js"],
  "src/interrupts/lazy-decision-panel.ts": ["./DecisionPanel.js"],
  "src/interrupts/DecisionPanel.tsx": ["./AnswerAllForm.js"],
  "src/presets/LazyPresetSheet.tsx": ["./PresetSheet.js"],
  "src/try-call/LazyTryCallView.tsx": ["./TryCallView.js"],
  "src/try-call/LazyPromptPlayground.tsx": ["./PromptPlayground.js"],
  "src/try-call/try-call-loader.ts": ["./TryCallView.js"],
  "src/calls/TimingView.tsx": ["./TraceDetails.js"],
  "src/events/events-menu.ts": ["./EventsDrawer.js"],
  "src/fork/lazy-fork-panel.ts": ["./ForkPanel.js"],
  "src/calls/ToolDecisionForm.tsx": ["./decision-foot-clear.js"],
  "src/threads/ImportThreadAction.tsx": ["./ImportThread.js"],
  "src/connection/key-facts-load.ts": ["./KeyFacts.js"],
  "src/app/registry.ts": ["../tree/TreeEntryView.js", "../society/SocietyEntryView.js", "../chat/BridgeChatScreen.js"],
  "src/app/App.tsx": ["./RunName.js"],
  "src/app/CallerChip.tsx": ["../connection/KeySwitchedNote.js"],
  "src/add-model/useModelGate.tsx": ["./DeploymentNeedSheet.js"]
};

export function inlineWorkspaceSubchunks(packageRoot) {
  return {
    name: "studio-inline-workspace-subchunks",
    setup(build) {
      build.onLoad({ filter: /[\\/]src[\\/].*\.tsx?$/ }, (args) => {
        const rel = path.relative(packageRoot, args.path).split(path.sep).join("/");
        const specs = INLINED_WORKSPACE_SUBCHUNKS[rel];
        if (specs === undefined) return undefined;
        let source = readFileSync(args.path, "utf8");
        const imports = [];
        let index = 0;
        for (const spec of specs) {
          const needle = `import(${JSON.stringify(spec)})`;
          if (!source.includes(needle)) throw new Error(`${rel} no longer contains ${needle} listed in INLINED_WORKSPACE_SUBCHUNKS`);
          const id = `__studioSubchunk${index++}`;
          imports.push(`import * as ${id} from ${JSON.stringify(spec)};`);
          const escapedSpec = JSON.stringify(spec).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          source = source
            .replace(new RegExp(`typeof\\s+import\\(${escapedSpec}\\)`, "g"), `typeof ${id}`)
            .replaceAll(needle, `Promise.resolve(${id})`);
        }
        return { contents: `${imports.join("\n")}\n${source}`, loader: rel.endsWith(".tsx") ? "tsx" : "ts" };
      });
    }
  };
}

/** The text of a class method (`    name(...) { ... }` or `    async name(...) { ... }`) from its start, and where it ends. */
function methodSpan(source, name) {
  const found = [...source.matchAll(new RegExp(`^    (?:async )?${name}\\(`, "gm"))];
  if (found.length !== 1) throw new Error(`StudioClient: ${found.length} methods named ${name}, not 1`);
  const start = found[0].index;
  let at = start + found[0][0].length - 1, depth = 0;
  do { depth += source[at] === "(" ? 1 : source[at] === ")" ? -1 : 0; at += 1; } while (depth > 0);
  at = source.indexOf("{", at);
  for (depth = 0; ; at += 1) {
    depth += source[at] === "{" ? 1 : source[at] === "}" ? -1 : 0;
    if (depth === 0) return [start, at + 1];
  }
}

export function prunedClientMethods(srcDir) {
  return {
    name: "studio-pruned-client-methods",
    setup(build) {
      build.onStart(() => {
        const pattern = new RegExp(`\\.(${PRUNED_CLIENT_METHODS.join("|")})\\b`);
        const visit = (dir) => {
          for (const entry of readdirSync(dir, { withFileTypes: true })) {
            const file = path.join(dir, entry.name);
            if (entry.isDirectory()) { if (entry.name !== "testing") visit(file); continue; }
            if (!/\.tsx?$/.test(entry.name) || /\.test\.tsx?$/.test(entry.name)) continue;
            const hit = pattern.exec(readFileSync(file, "utf8"));
            if (hit !== null) throw new Error(`${file} reads ${hit[0]}, which PRUNED_CLIENT_METHODS (build/page-plugins.mjs) cuts from the page's StudioClient`);
          }
        };
        visit(srcDir);
      });
      build.onLoad({ filter: /[\\/]studio-protocol[\\/]dist[\\/]client[\\/]client\.js$/ }, (args) => {
        let source = readFileSync(args.path, "utf8");
        // client.js holds none of the text pureProtocolEnums rewrites; an onLoad result ends the chain, so keep it that way.
        for (const name of PRUNED_CLIENT_METHODS) {
          const [from, to] = methodSpan(source, name);
          source = source.slice(0, from) + source.slice(to);
        }
        for (const name of PRUNED_CLIENT_METHODS) {
          if (new RegExp(`\\.${name}\\(`).test(source)) throw new Error(`StudioClient: a kept method calls ${name}`);
        }
        // Drop named import declarations whose bindings no kept method references (e.g. run-analytics, prompts, approvals).
        source = source.replace(/import \{([^}]+)\} from "[^"]+";\s*/g, (line, names) => {
          const rest = source.replace(line, "");
          const localNames = names.split(",").map((part) => part.trim().split(/\s+as\s+/).pop()?.trim()).filter(Boolean);
          return localNames.some((id) => new RegExp(`\\b${id}\\b`).test(rest)) ? line : "";
        });
        return { contents: source, loader: "js" };
      });
    }
  };
}
