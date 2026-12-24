// `omega init --template langgraph-python`: the Python LangGraph starter. One concern: the six files' contents, held as
// constants (nothing is read at run time, so the CLI build ships them), and the writer that puts them in a folder.
// The graph follows LangGraph's own `new-langgraph-project-python` template (a typed state, one node, a compiled
// `graph`), kept deterministic: no model call, no key, no network. langgraph.json uses only the keys Studio runs from a
// Python project (`graphs` and `$schema`); the pins are the ones the Python bridge is tested against
// (sdks/python/omega_bridge/fixtures/langgraph-python/requirements.txt), and init-langgraph-python.test.ts holds them equal.
import { mkdir } from "node:fs/promises";

export const LANGGRAPH_PYTHON_TEMPLATE = "langgraph-python";

export interface LangGraphPythonStarterFile { readonly path: string; readonly content: string }

const GRAPH_PY = `"""A small LangGraph graph: one node that returns a fixed string built from its input.

It calls no model and needs no key, so it runs as it is. Replace call_model with your own logic.
"""
from __future__ import annotations

from typing_extensions import TypedDict

from langgraph.graph import StateGraph


class State(TypedDict):
    changeme: str


def call_model(state: State) -> dict[str, str]:
    return {"changeme": "output from call_model for: " + state["changeme"]}


graph = (
    StateGraph(State)
    .add_node(call_model)
    .add_edge("__start__", "call_model")
    .compile(name="New Graph")
)
`;

const LANGGRAPH_JSON = `{
  "$schema": "https://langgra.ph/schema.json",
  "graphs": {
    "agent": "./graph.py:graph"
  }
}
`;

// The pins of the Python bridge's tested runtime (the fixture's direct pins).
const REQUIREMENTS = `# The versions Omega's Python bridge is tested against.
langgraph==1.2.22
langchain==1.5.0
langchain-core==1.8.0
langgraph-checkpoint==4.3.1
langgraph-checkpoint-sqlite==3.1.3
orjson==3.13.0
`;

const ENV_EXAMPLE = `# Optional settings for your own code. Copy this file to .env and fill in what you use.
# The starter graph needs none of them.
# OPENAI_API_KEY=
# ANTHROPIC_API_KEY=
# LANGSMITH_API_KEY=
`;

const GITIGNORE = `.env
.venv/
__pycache__/
.omega/
`;

const README = `# Python LangGraph starter

A LangGraph graph that opens in Omega Studio as it is. It calls no model and needs no key.

## Files

- \`graph.py\`: the graph. \`graph\` is a compiled \`StateGraph\` with one node, \`call_model\`.
- \`langgraph.json\`: names the graph \`agent\`. Studio reads \`graphs\` and \`$schema\` from this file.
- \`requirements.txt\`: the versions Omega's Python bridge is tested against.
- \`.env.example\`: optional settings for your own code. Copy it to \`.env\` if you add a model call.

## Run it

1. Create the environment: \`uv venv --python 3.12 && uv pip install -r requirements.txt\`
   Without uv, use the standard library with Python 3.12: \`python3 -m venv .venv && .venv/bin/pip install -r requirements.txt\` (on Debian/Ubuntu, run \`sudo apt install python3-venv python3-pip\` first).
2. Open Studio in this folder: \`omega dev\`
3. Pick the \`agent\` graph and send \`{"changeme": "hello"}\`. It ends with \`{"changeme": "output from call_model for: hello"}\`.

Studio starts the graph from \`.venv\` in this folder. \`.env\` is for your own code and is not read by this starter.
`;

export function langGraphPythonStarterFiles(platform: NodeJS.Platform = process.platform): LangGraphPythonStarterFile[] {
  return [
    { path: "langgraph.json", content: LANGGRAPH_JSON },
    { path: "graph.py", content: GRAPH_PY },
    { path: "requirements.txt", content: REQUIREMENTS },
    { path: ".env.example", content: ENV_EXAMPLE },
    { path: "README.md", content: platform === "win32" ? README.replace(README_FIRST_STEP, README_FIRST_STEP_WINDOWS) : README },
    { path: ".gitignore", content: GITIGNORE }
  ];
}

/** The next steps the receipt lists, relative to the new folder. */
export const LANGGRAPH_PYTHON_NEXT_COMMANDS: readonly string[] = [
  "uv venv --python 3.12 && uv pip install -r requirements.txt",
  "omega dev"
];

/** The first step without uv: the standard library venv and pip (Debian/Ubuntu need python3-venv and python3-pip). */
export const LANGGRAPH_PYTHON_WITHOUT_UV_COMMAND = "python3 -m venv .venv && .venv/bin/pip install -r requirements.txt";

/** The receipt line that gives the stdlib fallback for the uv step. */
export const LANGGRAPH_PYTHON_WITHOUT_UV_LINE =
  `Without uv: ${LANGGRAPH_PYTHON_WITHOUT_UV_COMMAND} (Python 3.12; on Debian/Ubuntu, sudo apt install python3-venv python3-pip first).\n`;

export async function ensureStarterDirectory(targetDir: string): Promise<void> {
  await mkdir(targetDir, { recursive: true });
}

/**
 * On Windows the steps are one command a line: Windows PowerShell has no `&&`. There is no `python3` there, and a venv
 * keeps its programs in `Scripts`.
 */
const WINDOWS_UV_STEPS = ["uv venv --python 3.12", "uv pip install -r requirements.txt"] as const;
const WINDOWS_VENV_STEPS = ["python -m venv .venv", ".venv\\Scripts\\python -m pip install -r requirements.txt"] as const;

/** The README's first step, up to the second one, and the same for Windows. */
const README_FIRST_STEP = README.slice(README.indexOf("1. Create"), README.indexOf("2. Open Studio"));
const README_FIRST_STEP_WINDOWS = `1. Create the environment: \`${WINDOWS_UV_STEPS.join("`, then `")}\`
   Without uv, use the standard library with Python 3.12: \`${WINDOWS_VENV_STEPS.join("`, then `")}\`.
`;

/** The human next steps after the `cd`. */
export function langGraphPythonNextCommands(platform: NodeJS.Platform = process.platform): readonly string[] {
  return platform === "win32" ? [...WINDOWS_UV_STEPS, "omega dev"] : LANGGRAPH_PYTHON_NEXT_COMMANDS;
}

/** The receipt's fallback for the uv steps. */
export function langGraphPythonWithoutUvLines(platform: NodeJS.Platform = process.platform): readonly string[] {
  return platform === "win32"
    ? ["Without uv, in place of the two uv commands (Python 3.12):\n", ...WINDOWS_VENV_STEPS.map((step) => `  ${step}\n`)]
    : [LANGGRAPH_PYTHON_WITHOUT_UV_LINE];
}
