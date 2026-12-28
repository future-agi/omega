// A Python project in which no agent was found says which files were looked at and, for a framework without an adapter, the way on.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { EmptyProject, OWN_PROCESS_DOCS, PYTHON_DOCS } from "./EmptyProject.js";

const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, " ")
    .replace(/ ([.,])/g, "$1")
    .trim();
const start = <section data-testid="start-sample">Make a first agent</section>;
const page = (python?: { files: string[]; frameworks: string[] }) =>
  renderToStaticMarkup(<EmptyProject project="shop" start={start} python={python} />);
const notice = (html: string) =>
  /<p[^>]*data-testid="python-seen"[^>]*>.*?<\/p>/s.exec(html)?.[0] ?? "";

describe("an empty project with Python files", () => {
  it("names the framework that has no adapter, its file, and how to run the agent all the same", () => {
    const html = page({ files: ["agent.py"], frameworks: ["LlamaIndex"] });
    expect(text(notice(html))).toBe(
      "Found LlamaIndex in agent.py. Studio has no adapter for LlamaIndex, so it does not find this agent by itself. " +
        "Run it in a process of its own: omega.studio.json names the command that starts it. How to run any agent",
    );
    expect(notice(html)).toContain(`href="${OWN_PROCESS_DOCS}"`);
    expect(html.indexOf("python-seen")).toBeLessThan(html.indexOf("start-cards"));
    expect(html.indexOf("start-other")).toBeLessThan(html.indexOf("start-sample"));
  });

  it("names the files where no framework was recognized", () => {
    const said = notice(page({ files: ["a.py", "b.py", "src/c.py"], frameworks: [] }));
    // The whole notice: it does not send anybody to the terminal, which says nothing about files that import no known framework.
    expect(text(said)).toBe(
      "Looked in the Python files of this project, such as a.py, b.py and src/c.py, and found no agent that Studio knows. " +
        "What Studio looks for in Python files",
    );
    expect(said).toContain(`href="${PYTHON_DOCS}"`);
  });

  it("changes nothing for a folder without Python files", () => {
    const html = page();
    expect(html).not.toContain("python-seen");
    expect(html.indexOf("start-sample")).toBeLessThan(html.indexOf("start-add"));
  });
});
