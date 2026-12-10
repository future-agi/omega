import { describe, expect, it } from "vitest";
import { describeLangGraph, pythonBuildKeyProblem, pythonVersionProblem } from "./config.js";

// The same accept/refuse table as sdks/python/omega_bridge/test_langgraph_extended_keys.py (BUILD_KEYS / REFUSED):
// the Studio Python branch and the child must decide alike.
const python = { agent: "./agent.py:graph" };
const node = { agent: "./src/agent.ts:graph" };
const ACCEPTED: Record<string, unknown> = {
  pip_installer: "uv", keep_pkg_tools: ["pip", "wheel"], api_version: "0.4", dockerfile_lines: ["RUN echo build-only", "ENV EXTRA=1"],
  base_image: "langchain/langgraph-api:3.12", image_distro: "wolfi", ui: { agent: "./src/agent/ui.tsx" }, ui_config: { shared: ["react"] },
  pip_config_file: "./pip.conf", dependencies: [".", "./libs/shared", "httpx>=0.20", "pkg[extra]==1.2"]
};
const REFUSED: ReadonlyArray<readonly [string, unknown]> = [
  ["pip_installer", "conda"], ["pip_installer", 1], ["keep_pkg_tools", ["npm"]], ["keep_pkg_tools", "pip"], ["keep_pkg_tools", 2],
  ["api_version", "1.2.3.4"], ["api_version", 1], ["api_version", "latest"], ["image_distro", "bullseye"], ["image_distro", "alpine"],
  ["dockerfile_lines", "RUN x"], ["dockerfile_lines", [1]], ["base_image", 7], ["base_image", " "], ["ui", "x"], ["ui", { a: 1 }], ["ui_config", []],
  ["pip_config_file", "../pip.conf"], ["pip_config_file", "/etc/pip.conf"], ["pip_config_file", 3],
  ["dependencies", [".", "../outside"]], ["dependencies", [".", "/abs"]], ["dependencies", [".", "./libs/../libs"]],
  ["dependencies", ["git+https://example.invalid/x.git"]], ["dependencies", ["pkg @ https://example.invalid/p.whl"]],
  ["dependencies", ["-r req.txt"]], ["dependencies", ["a b"]], ["dependencies", ["pkg; python_version<'3'"]], ["dependencies", [""]],
  ["dependencies", [5]], ["dependencies", "."]
];

describe("Python langgraph.json extended keys", () => {
  it.each(Object.entries(ACCEPTED))("accepts %s on a Python project", (key, value) => {
    expect(pythonBuildKeyProblem(key, value)).toBeUndefined();
    expect(describeLangGraph({ graphs: python, [key]: value }, "langgraph.json")).toEqual([{ id: "agent", language: "python", module: "./agent.py", export: "graph" }]);
  });

  it.each(["3.11", "3.12", "3.100", "3.11-slim", "3.12-slim-bookworm", "4.0"])("accepts python_version %j on a Python project", (version) => {
    expect(pythonVersionProblem(version)).toBeUndefined();
    expect(describeLangGraph({ graphs: python, python_version: version }, "langgraph.json")).toHaveLength(1);
  });

  it.each(["3.10", "3.12-bullseye", "3", "3.12.1", "", " 3.12", "3.12\n", 3.12, null, ["3.12"], "2.7", "4", "\uff13.\uff11\uff12", 3, true])("refuses python_version %j like the child", (version) => {
    expect(pythonVersionProblem(version)).toContain("python_version");
    expect(() => describeLangGraph({ graphs: python, python_version: version }, "langgraph.json")).toThrow(/python_version/u);
  });

  it("keeps the Node refusal of python_version", () => {
    expect(() => describeLangGraph({ graphs: node, python_version: "3.12" }, "langgraph.json")).toThrow(/python_version/u);
  });

  it("accepts every key together", () => {
    expect(describeLangGraph({ graphs: python, ...ACCEPTED }, "langgraph.json")).toHaveLength(1);
  });

  it.each(REFUSED)("refuses %s = %j on a Python project with the key named", (key, value) => {
    expect(pythonBuildKeyProblem(key, value)).toContain(key);
    expect(() => describeLangGraph({ graphs: python, [key]: value }, "langgraph.json")).toThrow(new RegExp(key));
  });

  it("keeps the Node rules unchanged", () => {
    expect(() => describeLangGraph({ graphs: node, dependencies: [".", "./libs/shared"] }, "langgraph.json")).toThrow(/Omega installs only the project itself/u);
    expect(() => describeLangGraph({ graphs: node, pip_installer: "uv" }, "langgraph.json")).toThrow(/pip_installer/u);
    expect(() => describeLangGraph({ graphs: node, dockerfile_lines: ["RUN x"] }, "langgraph.json")).toThrow(/dockerfile_lines/u);
    expect(describeLangGraph({ graphs: node, dependencies: ["."], image_distro: "wolfi" }, "langgraph.json")).toHaveLength(1);
  });
});

describe("parity edge cases with the Python child", () => {
  it.each([" 0.4", "0.4 ", "٣.٤", "~=\u001c0.4"])("refuses api_version %j like the child", (value) => {
    expect(pythonBuildKeyProblem("api_version", value)).toContain("api_version");
  });
});
