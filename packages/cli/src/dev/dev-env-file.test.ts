import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { parseStudioDevArgs } from "./dev-command.js";
import { envFileKeyLine, projectEnvFileLine } from "./dev-env-file.js";
import { studioDevHumanLines } from "./dev-human-print.js";

let root = "";
beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-dev-env-file-")));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const MODEL = ["openai:gpt-4o-mini"],
  none = new Set<string>();

it("says that the model's key is in .env, a file omega dev does not read by itself, and how to use it", async () => {
  await writeFile(path.join(root, ".env"), '# keys\nexport OPENAI_API_KEY="file-key-0001"\n');
  const line = envFileKeyLine(MODEL, none, root, root);
  expect(line).toBe(
    "OPENAI_API_KEY is in this project's .env, which omega dev does not read by itself. To use it, stop and run: omega --env-file .env dev",
  );
  expect(envFileKeyLine(MODEL, none, root, path.dirname(root))).toContain(
    `omega --env-file ${path.basename(root)}/.env dev --project ${path.basename(root)}`,
  );
  expect(line).not.toContain("file-key-0001");
});

it("says nothing when the key is set, the file holds none, or no model needs it", async () => {
  expect(envFileKeyLine(MODEL, none, root, root), "no file").toBeUndefined();
  await writeFile(path.join(root, ".env"), "OPENAI_API_KEY=\nGROQ_API_KEY=made-up\n");
  expect(envFileKeyLine(MODEL, none, root, root), "an empty one").toBeUndefined();
  expect(
    envFileKeyLine(["groq:llama-3.3-70b"], new Set(["GROQ_API_KEY"]), root, root),
    "set in the shell",
  ).toBeUndefined();
  expect(envFileKeyLine(["echo", "ollama:qwen3"], none, root, root)).toBeUndefined();
  expect(
    envFileKeyLine([...MODEL, "groq:llama-3.3-70b"], none, root, root),
    "the one that is there",
  ).toContain("GROQ_API_KEY is in");
});

it("comes under the line with the models", () => {
  const lines = studioDevHumanLines({
    url: "http://127.0.0.1:4191",
    pageUrl: "http://127.0.0.1:4191/#t=x",
    opened: undefined,
    project: { name: "shop", entries: [], source: "fallback" },
    runnable: new Set(),
    models: "Models: none needed",
    storePath: "/p/.omega/studio/studio.sqlite",
    root: "/p",
    keys: false,
    envFile: "the line about the file",
  });
  const at = lines.findIndex((line) => line.startsWith("Models:"));
  expect(lines[at + 1]).toBe("the line about the file");
});

it.each(["sh$op", "a\\b", "red\u001b[31mshop", "two\nlines", "turned\u202eshop", "-shop"])(
  "says nothing for a folder that no shell takes as it is: %j",
  async (folder) => {
    await mkdir(path.join(root, folder));
    await writeFile(path.join(root, folder, ".env"), "OPENAI_API_KEY=file-key-0001\n");
    expect(envFileKeyLine(MODEL, none, path.join(root, folder), root)).toBeUndefined();
  },
);

it("names a command that omega dev takes", async () => {
  await mkdir(path.join(root, "my shop"));
  await writeFile(path.join(root, "my shop", ".env"), "OPENAI_API_KEY=file-key-0001\n");
  const line = envFileKeyLine(MODEL, none, path.join(root, "my shop"), root)!;
  expect(line).toMatch(/run: omega --env-file "my shop\/\.env" dev --project "my shop"$/);
  expect(parseStudioDevArgs(["--project", path.join(root, "my shop")]).projectPath).toBe(
    path.join(root, "my shop"),
  );
  const agent = { id: "a", name: "A", instructions: "Help.", model: MODEL[0] };
  const project = {
    root: path.join(root, "my shop"),
    entries: [{ body: { agents: [agent] } }],
  } as never as Parameters<typeof projectEnvFileLine>[0];
  expect(projectEnvFileLine({ ...project, source: "fallback" }, {})).toContain(
    "OPENAI_API_KEY is in",
  );
  expect(
    projectEnvFileLine({ ...project, source: "workflow" }, {}),
    "served with --workflow",
  ).toBeUndefined();
});
