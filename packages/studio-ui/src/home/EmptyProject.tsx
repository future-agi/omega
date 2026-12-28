// Home for a project with no agents (STUDIO-10X §6.2, "Empty project"): one sentence and three cards. "Start from a
// sample" (given as `start`: StartFromSample.tsx, present only when omega dev can create one) comes first; "Add Studio
// to my code" shows the manifest to add, with Copy; "Using another framework?" names as supported only what omega dev
// opens (Omega projects, a root langgraph.json naming Python ./file.py:graph graphs or JavaScript or TypeScript graphs, and
// Python agents the bridge's adapters find; critique B2) and lists what Studio can't do yet (§9.1, the public "Not yet" list) one click away. A folder with another
// framework's project file (`langgraph.json`, from `/info`) that still shows no agents gets one line naming it and the
// configs that do not open yet, so the empty list is explained, never a card that implies Studio opens it. When Studio
// shows what was added is said in the words the first card uses for a first agent: Studio reloads on its own once the
// file is saved (omega dev watches the project), and restarting omega dev covers reloads turned off.

import type { ReactElement, ReactNode } from "react";
import { CopyButton } from "../connection/CopyButton.js";

/** The card that adds Studio to existing code; the first card's next step names it, as on this page. */
export const ADD_STUDIO_TITLE = "Add Studio to my code";

/** How an agent that Studio does not find by itself is run by a command of the project. */
export const OWN_PROCESS_DOCS = "https://github.com/future-agi/omega/blob/main/docs/public-docs/deploy/any-language.md";

export const MANIFEST_SNIPPET = `{ "entries": [
  { "id": "support", "kind": "workflow",
    "module": "./src/support.ts",
    "export": "workflow" }
] }`;

/** What a langgraph.json may hold here, setting by setting. */
export const LANGGRAPH_JSON_DOCS = "https://github.com/future-agi/omega/blob/main/docs/public-docs/deploy/langgraph-json.md";

/** A project file that is there while the list is empty. The server says only that it is there, so the reason is not known here. */
const FOUND_WORDS: Readonly<Record<string, string>> = {
  "langgraph.json": "Studio got no agent from it. It may hold a setting or a graph location that Studio does not take."
};

/** STUDIO-10X §9.1, the public "Not yet" list: what Studio can't do yet, and until when, or the page that says more. */
export const NOT_YET: ReadonlyArray<readonly [what: string, until: string, page?: string]> = [
  ["Opening every langgraph.json", "which settings and graph locations Studio takes", LANGGRAPH_JSON_DOCS],
  ["Hosted review of tests", "not planned for the local Studio"],
  ["Attaching a Python debugger to non-LangGraph Python bridges", "Python LangGraph supports --debug-port (debugpy); Node uses --inspect"]
];

/** What Studio looks for in Python files, and why a file gives no agent. */
export const PYTHON_DOCS = "https://github.com/future-agi/omega/blob/main/docs/public-docs/deploy/python-discovery.md";

const listed = (names: readonly string[]): string => names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)!}`;

/** A Python project without an agent: the files that were looked at, and the way on for a framework that Studio has no adapter for. */
function PythonSeen({ files, frameworks }: { readonly files: readonly string[]; readonly frameworks: readonly string[] }): ReactElement {
  return frameworks.length > 0 ? (
    <p className="skipped-config" role="status" data-testid="python-seen">Found {listed(frameworks)} in <code>{listed(files)}</code>. Studio has no adapter for {listed(frameworks)},
      so it does not find this agent by itself. Run it in a process of its own: <code>omega.studio.json</code> names the command that starts
      it. <a href={OWN_PROCESS_DOCS} target="_blank" rel="noreferrer">How to run any agent</a></p>
  ) : (
    <p className="skipped-config" role="status" data-testid="python-seen">Looked in the Python files of this project, such as <code>{listed(files)}</code>, and found no agent
      that Studio knows. The terminal that runs <code>omega dev</code> says more. <a href={PYTHON_DOCS} target="_blank" rel="noreferrer">What Studio looks for in Python files</a></p>
  );
}

export function EmptyProject({ project, found = [], skipped = [], python, start }: {
  readonly project: string; readonly found?: readonly string[];
  /** Config files Studio found and did not load, each with why and how to fix it (`/info` project.skipped). */
  readonly skipped?: ReadonlyArray<{ readonly file: string; readonly reason: string; readonly fix: string }>;
  /** The Python files of a project without entries (`/info` project.python). */
  readonly python?: { readonly files: readonly string[]; readonly frameworks: readonly string[] } | undefined;
  /** The "Start from a sample" card, when omega dev can create one here. */
  readonly start?: ReactNode;
}): ReactElement {
  const named = found.filter((file) => FOUND_WORDS[file] !== undefined);
  return (
    <div className="empty-project" data-testid="home-empty">
      <h1 className="home-title">No agents found in {project}.</h1>
      <p className="muted">Studio lists the workflows, teams and agents your project declares.</p>
      {skipped.map((item) => (
        <p key={item.file} className="skipped-config" role="status" data-testid="skipped-config">
          <code>{item.file}</code> was not loaded: {item.reason} Fix: {item.fix}
        </p>
      ))}
      {python !== undefined && <PythonSeen {...python} />}
      <div className="start-cards">
        {python === undefined && start}
        <section className="start-card" aria-labelledby="start-add">
          <h2 id="start-add" className="start-card-title">{ADD_STUDIO_TITLE}</h2>
          <p>Save this as <code>omega.studio.json</code> in the project folder, pointing at your own module and export. Studio reloads on its own
            once it is saved. If your agents do not show, restart <code>omega dev</code>.</p>
          <pre className="snippet" data-testid="manifest-snippet">{MANIFEST_SNIPPET}</pre>
          <CopyButton text={MANIFEST_SNIPPET} label="Copy" testId="copy-manifest" />
        </section>
        <section className="start-card" aria-labelledby="start-other">
          <h2 id="start-other" className="start-card-title">Using another framework?</h2>
          {named.map((file) => (
            <p key={file} data-testid="found-framework">Found <code>{file}</code>. {FOUND_WORDS[file]}</p>
          ))}
          <p>Studio opens Omega projects, and a LangGraph project whose root <code>langgraph.json</code> names Python <code>./file.py:graph</code> graphs
            or JavaScript or TypeScript graphs. It also finds Python agents made with OpenAI Agents, CrewAI and other frameworks in the project's files,
            once their packages are installed. An OpenAI Agents project also needs <code>OPENAI_API_KEY</code> set where you start <code>omega dev</code>.</p>
          <p data-testid="own-process">An agent in another framework or another language can run in a process of its own: <code>omega.studio.json</code> names
            the command that starts it. <a href={OWN_PROCESS_DOCS} target="_blank" rel="noreferrer">How to run any agent</a></p>
          <details className="not-yet" data-testid="not-yet">
            <summary>What Studio can't do yet</summary>
            <ul className="not-yet-list">
              {NOT_YET.map(([what, until, page]) => (
                <li key={what}>{what} <span className="quiet">· {page === undefined ? until : <a href={page} target="_blank" rel="noreferrer">{until}</a>}</span></li>
              ))}
            </ul>
          </details>
        </section>
        {/* A new TypeScript agent is the last thing that somebody with Python files looks for. */}
        {python !== undefined && start}
      </div>
    </div>
  );
}
