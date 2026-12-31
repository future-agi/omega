// `GET /studio/v1/info` of a project without agents: its Python files are named only where Studio looked in them. Real server over HTTP.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { withStudioToken } from "@omega/studio-protocol";
import { afterEach, describe, expect, it } from "vitest";
import { discoverStudioProject } from "../project/manifest.js";
import type { StudioProject } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

const PLAIN = "import math\n";
const LLAMA = "from llama_index.core.agent.workflow import FunctionAgent\n";
type Found = Pick<StudioProject, "source" | "skippedConfigs">;

/** What the server says of a folder that holds these files; `found` is what the discovery of the project made of it. */
async function projectInfo(
  files: Readonly<Record<string, string>>,
  found: (root: string) => Found = () => ({ source: "fallback" }),
) {
  const scratch = fileURLToPath(new URL("../../.omega/", import.meta.url));
  await mkdir(scratch, { recursive: true });
  const root = await mkdtemp(path.join(scratch, "info-python-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) await writeFile(path.join(root, name), text);
  const { source, skippedConfigs } = found(root);
  const devStore = await StudioDevStore.open({ location: ":memory:" });
  cleanups.push(() => devStore.close());
  const server = await startStudioServer({
    devStore,
    project: {
      root,
      name: "shop",
      source,
      entries: [],
      secretValues: [],
      ...(skippedConfigs === undefined ? {} : { skippedConfigs }),
    },
  });
  cleanups.push(() => server.close());
  const response = await fetch(
    `${server.url}/studio/v1/info`,
    withStudioToken(server.token, { headers: {} }),
  );
  expect(response.status).toBe(200);
  return (
    (await response.json()) as {
      project: { source: string; python?: unknown; skipped?: ReadonlyArray<{ file: string }> };
    }
  ).project;
}

describe("the Python files in the info answer of a project without agents", () => {
  it("are named where Studio looked in them", async () => {
    expect((await projectInfo({ "shapes.py": PLAIN })).python).toEqual({
      files: ["shapes.py"],
      frameworks: [],
    });
    expect((await projectInfo({ "agent.py": LLAMA })).python).toEqual({
      files: ["agent.py"],
      frameworks: ["LlamaIndex"],
    });
  });

  it.each([
    ["a graph", PLAIN],
    ["a graph that uses another framework", LLAMA],
  ])(
    "are left out beside a langgraph.json that was not loaded, which alone says why there is no agent: %s",
    async (_what, text) => {
      const project = await projectInfo(
        {
          "langgraph.json": JSON.stringify({ graphs: { agent: "./graph.py:graph" }, nonsense: 1 }),
          "graph.py": text,
        },
        discoverStudioProject,
      );
      expect(project.skipped?.map((item) => item.file)).toEqual(["langgraph.json"]);
      expect(project).not.toHaveProperty("python");
    },
  );

  it("are left out where a manifest lists no agent, for then Studio looks in no Python file", async () => {
    const project = await projectInfo(
      { "omega.studio.json": '{ "entries": [] }', "tool.py": PLAIN },
      discoverStudioProject,
    );
    expect(project.source).toBe("manifest");
    expect(project).not.toHaveProperty("python");
  });

  it("are named beside such a manifest when they use a framework without an adapter, since the manifest is the way to run it", async () => {
    const project = await projectInfo(
      { "omega.studio.json": '{ "entries": [] }', "agent.py": LLAMA },
      discoverStudioProject,
    );
    expect(project.python).toEqual({ files: ["agent.py"], frameworks: ["LlamaIndex"] });
  });
});
