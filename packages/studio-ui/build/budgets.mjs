// Size budgets of the Studio page, gzipped: the initial load (INITIAL_DEFINITION, initialFiles), an agent's first view
// (AGENT_DEFINITION, AGENT_MODULES) and everything the build emits. The build fails when one is over. The README's Build
// section quotes both definitions. The first two are what a person waits for, so they are the tight ones; the total only
// keeps the whole page from growing unseen: a sheet or an editor that loads when it is opened counts there alone.

/** What counts as the page's initial load: the one definition the build guard measures and the README quotes. */
export const INITIAL_DEFINITION = "The initial load is every JS and CSS byte the first route (Home) requests before it is " +
  "interactive: index.html, the entry script with all its static imports (transitive), every chunk index.html preloads " +
  "(modulepreload) with its static imports, and the stylesheets index.html links, each measured with gzip at level 9. " +
  "Chunks the page loads with import() are not initial; the total is index.html and every file the build emits, " +
  "fonts included, gzip level 9 as well.";

/** What counts as an agent's first view: the definition the build guard measures and the README quotes. */
export const AGENT_DEFINITION = "An agent's first view is the initial load and every JS byte the page of an agent requests before " +
  "it is quiet and before anything on it is opened: the workspace's chunk, the map's and the subagent chip's, each with its static imports. A view that " +
  "opens later (a drawer, a sheet, an editor) loads after that, or when it is first opened, and is not part of it. Chat, a task tree and a " +
  "society draw no map and request less.";

/** The modules whose chunks the page of an agent imports as it opens. */
export const AGENT_MODULES = ["src/app/EntryScreen.tsx", "src/graph/Canvas.tsx", "src/subagents/subagent-chip.tsx"];

/**
 * The initial files of an esbuild metafile (INITIAL_DEFINITION): the entry script, every chunk it reaches through static
 * imports, each preloaded chunk with the chunks it reaches the same way, and the entry's stylesheet. Paths are the
 * metafile's output keys; dynamic imports and files the stylesheet names (fonts) are left out.
 * @param {{ outputs: Record<string, { imports: ReadonlyArray<{ path: string, kind: string, external?: boolean }>, cssBundle?: string }> }} metafile
 * @param {string} entry
 * @param {ReadonlyArray<string>} [preloads]
 * @returns {Set<string>}
 */
export function initialFiles(metafile, entry, preloads = []) {
  const files = new Set();
  const stylesheet = metafile.outputs[entry]?.cssBundle;
  if (stylesheet !== undefined) files.add(stylesheet);
  const queue = [entry, ...preloads];
  while (queue.length > 0) {
    const file = queue.shift();
    if (files.has(file)) continue;
    files.add(file);
    for (const item of metafile.outputs[file]?.imports ?? []) {
      if (item.kind === "import-statement" && item.external !== true) queue.push(item.path);
    }
  }
  return files;
}

export const INITIAL_LIMIT_GZIP_BYTES = 450 * 1024;
export const AGENT_LIMIT_GZIP_BYTES = 640 * 1024;
export const TOTAL_LIMIT_GZIP_BYTES = 1_200 * 1024;

/**
 * @param {{ indexGzipBytes: number, files: ReadonlyArray<{ name: string, gzipBytes: number, initial: boolean, agent?: boolean }> }} page
 * @returns {{ initialGzipBytes: number, agentGzipBytes: number, totalGzipBytes: number, initialLimitGzipBytes: number, agentLimitGzipBytes: number, totalLimitGzipBytes: number, problems: string[] }}
 */
export function checkStudioUiBudgets(page) {
  const initialGzipBytes = page.indexGzipBytes + page.files.filter((file) => file.initial).reduce((sum, file) => sum + file.gzipBytes, 0);
  const agentGzipBytes = initialGzipBytes + page.files.filter((file) => !file.initial && file.agent === true).reduce((sum, file) => sum + file.gzipBytes, 0);
  const totalGzipBytes = page.indexGzipBytes + page.files.reduce((sum, file) => sum + file.gzipBytes, 0);
  const problems = [];
  if (initialGzipBytes > INITIAL_LIMIT_GZIP_BYTES) {
    problems.push(`initial load is ${kb(initialGzipBytes)} gzipped; the budget is ${kb(INITIAL_LIMIT_GZIP_BYTES)}`);
  }
  if (agentGzipBytes > AGENT_LIMIT_GZIP_BYTES) {
    problems.push(`an agent's first view is ${kb(agentGzipBytes)} gzipped; the budget is ${kb(AGENT_LIMIT_GZIP_BYTES)}`);
  }
  if (totalGzipBytes > TOTAL_LIMIT_GZIP_BYTES) {
    problems.push(`all assets are ${kb(totalGzipBytes)} gzipped; the budget is ${kb(TOTAL_LIMIT_GZIP_BYTES)}`);
  }
  return {
    initialGzipBytes, agentGzipBytes, totalGzipBytes, initialLimitGzipBytes: INITIAL_LIMIT_GZIP_BYTES, agentLimitGzipBytes: AGENT_LIMIT_GZIP_BYTES,
    totalLimitGzipBytes: TOTAL_LIMIT_GZIP_BYTES, problems
  };
}

const kb = (bytes) => `${(bytes / 1024).toFixed(1)} KB`;
