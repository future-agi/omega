// Bundles a project's generative UI component files (langgraph.json `ui`) into one self-contained script per entry.
// The script is the project's own, untrusted code plus Studio's frame runtime and React; it runs only inside the
// sandboxed frame (omega-ui:load), never in the Studio page or this process. A file that cannot be built is an error
// naming it; nothing here throws for a project's mistake.
import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { build, type Message, type Plugin } from "esbuild";
import type { JsonObject, StudioEntryUi, StudioUiBuildError, StudioUiBundle } from "@omega/studio-protocol";

export interface BundleProjectUiOptions {
  readonly projectRoot: string;
  /** langgraph.json `ui`: graph id (entry id) -> component file relative to the project root. */
  readonly ui: Readonly<Record<string, string>>;
  /** langgraph.json `ui_config`, e.g. { shared: ["react"] }. Studio always supplies its own React. */
  readonly uiConfig: JsonObject;
}

interface Toolchain { readonly runtime: string; readonly resolveReact: (specifier: string) => string }

/** The frame runtime source and React come from the @omega/studio-ui package (its src is bundled; it ships no build of it). */
function toolchain(): Toolchain {
  const root = studioUiRoot();
  const runtime = path.join(root, "src", "gen-ui", "frame-runtime.ts");
  if (!existsSync(runtime)) throw new Error("Studio's frame runtime source (@omega/studio-ui src/gen-ui/frame-runtime.ts) was not found.");
  const require = createRequire(path.join(root, "package.json"));
  return { runtime, resolveReact: (specifier) => require.resolve(specifier) };
}

/** The @omega/studio-ui package directory, found the way node resolves a dependency (vitest and dist alike). */
function studioUiRoot(): string {
  const here = createRequire(import.meta.url);
  for (const directory of here.resolve.paths("@omega/studio-ui") ?? []) {
    const candidate = path.join(directory, "@omega", "studio-ui");
    if (existsSync(path.join(candidate, "package.json"))) return realpathSync(candidate);
  }
  throw new Error("The @omega/studio-ui package was not found.");
}

const isInside = (root: string, file: string): boolean => {
  const relative = path.relative(root, file);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
};
const posix = (file: string): string => file.split(path.sep).join("/");

/** Bundle each ui entry into one self-contained JS (+ CSS); a failing entry is an error naming its file, never a throw. */
export async function bundleProjectUi(options: BundleProjectUiOptions): Promise<StudioEntryUi> {
  const bundles: StudioUiBundle[] = [];
  const errors: StudioUiBuildError[] = [];
  let tools: Toolchain | undefined;
  let toolsError: string | undefined;
  try { tools = toolchain(); } catch (error) { toolsError = error instanceof Error ? error.message : String(error); }
  for (const [name, file] of Object.entries(options.ui)) {
    try {
      if (tools === undefined) throw new BuildProblem(`${file}: ${toolsError ?? "the UI toolchain is unavailable"}`);
      bundles.push(await bundleOne(options.projectRoot, name, file, tools));
    } catch (error) {
      errors.push({ name, file, message: error instanceof Error ? error.message : String(error) });
    }
  }
  return { bundles, errors };
}

const ENTRY_FILE = "omega-ui-entry.js";

class BuildProblem extends Error {}

async function bundleOne(projectRoot: string, name: string, file: string, tools: Toolchain): Promise<StudioUiBundle> {
  const root = path.resolve(projectRoot);
  const source = path.resolve(root, file);
  if (!isInside(root, source)) throw new BuildProblem(`${file}: a UI component file must be inside the project.`);
  if (!existsSync(source)) throw new BuildProblem(`${file}: the component file was not found.`);
  if (!isInside(realpathSync(root), realpathSync(source))) throw new BuildProblem(`${file}: a UI component file must be inside the project.`);
  const entry = [
    `import * as project from ${JSON.stringify(posix(source))};`,
    `import { createElement } from "react";`,
    `import { createRoot } from "react-dom/client";`,
    `import { startFrameRuntime } from ${JSON.stringify(posix(tools.runtime))};`,
    `const exported = project.default !== null && typeof project.default === "object" ? project.default : project;`,
    `startFrameRuntime({ components: exported, createElement, createRoot });`
  ].join("\n");
  const result = await build({
    stdin: { contents: entry, resolveDir: root, loader: "js", sourcefile: ENTRY_FILE },
    absWorkingDir: root,
    outdir: path.join(root, ".omega-ui-out"),
    write: false,
    bundle: true,
    format: "iife",
    platform: "browser",
    target: "es2020",
    jsx: "automatic",
    minifyWhitespace: true,
    minifyIdentifiers: true,
    legalComments: "none",
    logLevel: "silent",
    preserveSymlinks: true,
    define: { "process.env.NODE_ENV": '"production"' },
    loader: { ".png": "dataurl", ".jpg": "dataurl", ".jpeg": "dataurl", ".gif": "dataurl", ".webp": "dataurl", ".svg": "dataurl" },
    plugins: [reactPlugin(tools), containmentPlugin(root)]
  }).catch((error: unknown) => {
    const messages = (error as { errors?: Message[] }).errors;
    throw new BuildProblem(messages === undefined || messages.length === 0
      ? `${file}: ${error instanceof Error ? error.message : String(error)}`
      : messages.map(describe).join("\n"));
  });
  const script = result.outputFiles.find((output) => output.path.endsWith(".js"))?.text;
  if (script === undefined) throw new BuildProblem(`${file}: the build produced no script.`);
  const cssText = result.outputFiles.find((output) => output.path.endsWith(".css"))?.text;
  const css = cssText === undefined || cssText === "" ? null : cssText;
  // The frame is sent the script alone: the script puts the stylesheet in its own document.
  const js = css === null ? script : `${script}\n;(function(){var s=document.createElement("style");s.textContent=${JSON.stringify(css)};document.head.appendChild(s)})();\n`;
  const hash = createHash("sha256").update(js).update("\0").update(css ?? "").digest("hex").slice(0, 32);
  return { name, file, hash, js, css };
}

function describe(message: Message): string {
  const where = message.location === null ? "" : `${message.location.file}:${message.location.line}:${message.location.column}: `;
  return `${where}${message.text}`;
}

/** The only ids a UI component may import from React; each resolves through this fixed map, never through the specifier text. */
const REACT_IDS = ["react", "react/jsx-runtime", "react/jsx-dev-runtime", "react-dom", "react-dom/client"] as const;
const REACT_RESOLVERS: Readonly<Record<(typeof REACT_IDS)[number], (tools: Toolchain) => string>> = Object.freeze({
  "react": (tools) => tools.resolveReact("react"),
  "react/jsx-runtime": (tools) => tools.resolveReact("react/jsx-runtime"),
  "react/jsx-dev-runtime": (tools) => tools.resolveReact("react/jsx-dev-runtime"),
  "react-dom": (tools) => tools.resolveReact("react-dom"),
  "react-dom/client": (tools) => tools.resolveReact("react-dom/client")
});
const REACT_ONLY = `a UI component may import only ${REACT_IDS.slice(0, -1).join(", ")} and ${REACT_IDS[REACT_IDS.length - 1]}`;
const SPECIFIER_CAP = 120;

/** The import specifier as an error echoes it: printable ASCII only, at most SPECIFIER_CAP characters. */
export function printableSpecifier(specifier: string): string {
  const plain = specifier.replace(/[^\x20-\x7e]/gu, "?");
  return plain.length > SPECIFIER_CAP ? `${plain.slice(0, SPECIFIER_CAP)}…` : plain;
}

/** React and its renderer always come from Studio's copy, so a project's own react is never bundled. Only the allowed ids resolve. */
function reactPlugin(tools: Toolchain): Plugin {
  return {
    name: "studio-react",
    setup(build) {
      build.onResolve({ filter: /^react(?:-dom)?(?:\/.*)?$/ }, (args) => {
        if (!Object.hasOwn(REACT_RESOLVERS, args.path)) return { errors: [{ text: `${printableSpecifier(args.path)}: ${REACT_ONLY}` }] };
        return { path: REACT_RESOLVERS[args.path as (typeof REACT_IDS)[number]](tools) };
      });
    }
  };
}

/** An import made from project code must resolve inside the project root. */
function containmentPlugin(root: string): Plugin {
  const realRoot = realpathSync(root);
  return {
    name: "studio-containment",
    setup(build) {
      build.onResolve({ filter: /.*/ }, async (args) => {
        if (args.pluginData === "studio-inner" || args.kind === "entry-point") return undefined;
        if (path.resolve(root, args.importer) === path.join(root, ENTRY_FILE) || !isInside(root, path.resolve(root, args.importer))) return undefined;
        const resolved = await build.resolve(args.path, { importer: args.importer, resolveDir: args.resolveDir, kind: args.kind, pluginData: "studio-inner" });
        if (resolved.errors.length > 0 || resolved.external) return resolved;
        const absolute = resolved.path;
        const inside = isInside(root, absolute) && (absolute.includes(`${path.sep}node_modules${path.sep}`) || !existsSync(absolute) || isInside(realRoot, realpathSync(absolute)));
        if (!inside) return { errors: [{ text: `${args.path} resolves outside the project; a UI component may only import files inside the project.` }] };
        return resolved;
      });
    }
  };
}
