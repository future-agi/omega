import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { promptCommand, type PromptCommandIo } from "./prompt-command.js";

describe("prompt CLI command", () => {
  it("captures, renders, lists, and diffs file-backed prompt versions", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-prompt-cli-"));
    const storePath = path.join(tmp, "prompts.json");
    const specPath = path.join(tmp, "omega.agent.json");

    try {
      await writeFile(specPath, `${JSON.stringify({
        id: "agent_prompt_cli",
        name: "Prompt CLI Agent",
        instructions: "Answer {{tenant}}.",
        model: "echo",
        version: "2026.05.23",
        memory: { enabled: true, scopes: ["workspace"] },
        learning: { mode: "candidate" },
        sandbox: { mode: "local" }
      }, null, 2)}\n`, "utf8");

      const captured = await runPromptCommand([
        "from-spec",
        "--spec",
        specPath,
        "--store",
        storePath,
        "--tag",
        "release",
        "--json"
      ]);
      expect(captured.version).toMatchObject({
        promptId: "agent:agent_prompt_cli:instructions",
        version: 1,
        variables: [expect.objectContaining({ name: "tenant", required: true })]
      });

      const rendered = await runPromptCommand([
        "render",
        "latest",
        "--prompt-id",
        captured.version.promptId,
        "--store",
        storePath,
        "--var",
        "tenant=Future AGI",
        "--json"
      ]);
      expect(rendered.render.rendered).toBe("Answer Future AGI.");

      const created = await runPromptCommand([
        "version",
        "--prompt-id",
        captured.version.promptId,
        "--name",
        "Prompt CLI Agent instructions",
        "--template",
        "Answer {{tenant}} with {{tone}} tone.",
        "--variable",
        "tone:string=concise",
        "--tag",
        "release",
        "--json",
        "--store",
        storePath
      ]);
      expect(created.version).toMatchObject({
        version: 2,
        previousVersionId: captured.version.id
      });

      const list = await runPromptCommand(["list", "--store", storePath, "--prompt-id", captured.version.promptId, "--json"]);
      expect(list.count).toBe(2);

      const diff = await runPromptCommand([
        "diff",
        "--store",
        storePath,
        "--from",
        captured.version.id,
        "--to",
        created.version.id,
        "--json"
      ]);
      expect(diff.diff.changed).toBe(true);
      expect(diff.diff.changes).toEqual(expect.arrayContaining([expect.objectContaining({ path: "$.template", status: "changed" })]));

      expect(JSON.parse(await readFile(storePath, "utf8"))).toMatchObject({
        versions: [expect.objectContaining({ id: captured.version.id }), expect.objectContaining({ id: created.version.id })]
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  // W-053: get, render and diff all open the store through promptStoreFromArgs, so they honour
  // --store, but their usage lines never said so and a reader assumed the default path was fixed.
  it("help lists --store on every subcommand that reads the store", async () => {
    const chunks: string[] = [];
    const io: PromptCommandIo = {
      stdout: {
        write(chunk: string): void {
          chunks.push(chunk);
        }
      },
      stdin: emptyStdin()
    };
    await expect(promptCommand(["--help"], io)).resolves.toBe(0);
    const help = chunks.join("");
    for (const subcommand of ["from-spec", "version", "list", "get", "render", "diff"]) {
      const line = help.split("\n").find((candidate) => candidate.trim().startsWith(`omega prompt ${subcommand} `)) ?? "";
      expect(line, `omega prompt ${subcommand}`).toContain("[--store .omega/prompts.json]");
    }
  });
});

async function runPromptCommand(args: string[]): Promise<any> {
  const chunks: string[] = [];
  const io: PromptCommandIo = {
    stdout: {
      write(chunk: string): void {
        chunks.push(chunk);
      }
    },
    stdin: emptyStdin()
  };
  await promptCommand(args, io);
  return JSON.parse(chunks.join("")) as any;
}

async function* emptyStdin(): AsyncIterable<Buffer | string> {
  // No stdin content is needed for these command-path tests.
}
