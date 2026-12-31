// What the page of an empty project is told about the Python files in it: read as text, never run, and only those discovery looks at.
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PYTHON_WITHOUT_ADAPTER, pythonSeen } from "./python-seen.js";

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function project(files: Readonly<Record<string, string>>): string {
  const dir = mkdtempSync(path.join(tmpdir(), "studio-python-seen-"));
  made.push(dir);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    writeFileSync(path.join(dir, name), text);
  }
  return dir;
}

describe("the Python files of a project without an agent", () => {
  it.each([
    ["LlamaIndex", "from llama_index.core.agent.workflow import FunctionAgent\n"],
    ["Haystack", "import os\nfrom haystack import Pipeline\n"],
    ["DSPy", "import dspy\n"],
    ["DSPy", "try:\n    import dspy, os\nexcept ImportError: pass\n"],
  ])("names %s and the file that uses it", (framework, text) => {
    expect(pythonSeen(project({ "agent.py": text, "util.py": "x = 1\n" }))).toEqual({
      files: ["agent.py"],
      frameworks: [framework],
    });
  });

  it("names the files where no such framework is imported, and reads no word in a comment, a string or a longer name as one", () => {
    expect(
      pythonSeen(
        project({
          "src/run.py":
            "# import dspy\ntext = 'from haystack import x'\nimport dspy_tools\nimport haystacks\n",
        }),
      ),
    ).toEqual({ files: ["src/run.py"], frameworks: [] });
  });

  it("looks where discovery looks: not at tests, hidden or dependency folders, or through a link", () => {
    const dir = project({
      "test_agent.py": "import dspy\n",
      ".venv/lib/a.py": "import dspy\n",
      "node_modules/a.py": "import dspy\n",
      "notes.txt": "import dspy\n",
    });
    symlinkSync(path.join(dir, "test_agent.py"), path.join(dir, "linked.py"));
    expect(pythonSeen(dir)).toBeUndefined();
    expect(pythonSeen(path.join(dir, "gone"))).toBeUndefined();
  });

  it("names only frameworks that the Python bridge has no adapter for", () => {
    const adapters = readdirSync(
      new URL("../../../../sdks/python/omega_bridge/adapters/", import.meta.url),
    );
    for (const name of Object.keys(PYTHON_WITHOUT_ADAPTER))
      expect(adapters).not.toContain(`${name}.py`);
  });
});
