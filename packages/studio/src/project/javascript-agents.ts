// What omega dev and omega serve say of the JavaScript agents beside Python ones: one concern. They are started only when package.json names
// them (foreign-sources.ts discoverBridges), so a project that has some is told which file looks like one and what to write. Only the text of
// the files is looked at, and it decides nothing but this line: a file that is named here wrongly is still not started.

import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { namesJavaScriptAgents, NODE_EXCLUDED, nodeBridgeSdkOf } from "./foreign-sources.js";

/** The selection id of the Node runtime's adapter (bridge-runtime-node src/adapters), by the package that a file imports. */
const FRAMEWORKS: Readonly<Record<string, string>> = {
  ai: "vercel-ai",
  "@mastra/core": "mastra",
  "@langchain/langgraph": "langgraph-js",
};
const IMPORT = /\bfrom\s*["'](ai|@mastra\/core|@langchain\/langgraph)(?:\/[^"'\n]*)?["']/;
/** An export that is made as these packages make an agent, and that the Node runtime takes: no graph that is not compiled, none with a checkpointer of its own. */
const AGENT =
  /^[ \t]*export\s+(?:const|let|var)\s+([A-Za-z$][\w$]*)\s*(?::[^=\n]+)?=\s*(?:await\s+)?(?:new\s+(?:ToolLoopAgent|Experimental_Agent|Agent)\b|(?:createReactAgent|createAgent)\s*[<(]|[\w$]+\s*\.\s*compile\s*\((?![^;]*\bcheckpointer\b))/m;
/** A statement of the file itself: it does something when the file is run (a bot that logs in, a server, a timer, a script). A main guard does not. */
const DOES =
  /^(?!(?:import|export|const|let|var|function|async function|class|abstract class|type|interface|enum|declare)\b|if\s*\(|\/[/*]|["'`})\]])\S/m;
const SHOWN = 3,
  FILES_READ = 2_000,
  MAX_BYTES = 262_144;

export interface JavaScriptAgent {
  readonly framework: string;
  readonly module: string;
  readonly export: string;
}

/** The files under `root` that look like an agent and like nothing else, at most {@link SHOWN} of them. */
export function javaScriptAgents(root: string): readonly JavaScriptAgent[] {
  const found: JavaScriptAgent[] = [];
  const folders = [""];
  let read = 0;
  for (
    let folder = folders.shift();
    folder !== undefined && found.length < SHOWN && read < FILES_READ;
    folder = folders.shift()
  ) {
    let items;
    try {
      items = readdirSync(path.join(root, folder), { withFileTypes: true }).sort((a, b) =>
        a.name < b.name ? -1 : 1,
      );
    } catch {
      continue;
    }
    for (const item of items) {
      const file = folder === "" ? item.name : `${folder}/${item.name}`;
      // A name that is not plain is not repeated in a line that a person copies.
      if (item.name.startsWith(".") || !/^[\w@./-]{1,200}$/.test(file)) continue;
      if (item.isDirectory()) {
        if (!NODE_EXCLUDED.has(item.name)) folders.push(file);
        continue;
      }
      if (
        !item.isFile() ||
        !/\.(?:m?js|m?ts)$/.test(item.name) ||
        /\.(?:d|test|spec|config)\.(?:m?js|m?ts)$/.test(item.name) ||
        found.length === SHOWN
      )
        continue;
      let text: string;
      try {
        if (statSync(path.join(root, file)).size > MAX_BYTES) continue;
        text = readFileSync(path.join(root, file), "utf8");
      } catch {
        continue;
      }
      read += 1;
      const framework = FRAMEWORKS[IMPORT.exec(text)?.[1] ?? ""],
        exported = AGENT.exec(text)?.[1];
      if (framework !== undefined && exported !== undefined && !DOES.test(text))
        found.push({ framework, module: `./${file}`, export: exported });
    }
  }
  return found;
}

/** The line for a project with Python agents whose package.json says nothing of its JavaScript ones; undefined when no file looks like one. */
export function javaScriptAgentsLine(root: string): string | undefined {
  if (nodeBridgeSdkOf(root) === undefined || namesJavaScriptAgents(root) !== undefined)
    return undefined;
  const agents = javaScriptAgents(root);
  if (agents.length === 0) return undefined;
  const files = [...new Set(agents.map(({ module }) => module))];
  return (
    `omega: ${files.join(", ")} ${files.length === 1 ? "looks like a JavaScript agent" : "look like JavaScript agents"}. Beside Python agents Omega starts no JavaScript by itself. ` +
    `To open ${agents.length === 1 ? "it" : "them"} (${files.length === 1 ? "the file is" : "the files are"} run then), write into package.json: "omega": { "agents": ${JSON.stringify(agents)} }\n`
  );
}
