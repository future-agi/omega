import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createBaselineBashTools } from "../baseline-bash-tools.js";
import { spillCommandOutput } from "../command-output-spill.js";
import { ProviderRegistry } from "../models.js";
import { OmegaRuntime } from "../runtime.js";
import { LocalSandbox } from "../sandbox.js";
import { ToolRegistry } from "../tools.js";
import type { ModelRequest, ModelResponse } from "../types.js";
import { collapseCarriageReturns, shapeCommandOutput } from "./output-shaping.js";

let root = "";
beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-output-shaping-"));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const lines = (count: number): string =>
  Array.from({ length: count }, (_, at) => `line ${String(at + 1).padStart(5, "0")}\n`).join("");
const spill = { tool: "shell", stream: "stdout", readToolName: "file_read" } as const;

describe("shapeCommandOutput", () => {
  it("shows a third from the start and two thirds from the end, whole lines only", () => {
    const text = lines(5_000);
    const view = shapeCommandOutput(text, 9_000)!;
    expect(view.head.startsWith("line 00001\n")).toBe(true);
    expect(view.head.endsWith("\n")).toBe(true);
    expect(view.tail.endsWith("line 05000\n")).toBe(true);
    expect(view.tail.startsWith("line ")).toBe(true);
    expect(view.head.length / 9_000).toBeCloseTo(1 / 3, 2);
    expect(view.tail.length / 9_000).toBeCloseTo(2 / 3, 2);
    expect(view.head + text.slice(view.omittedStart, view.omittedEnd) + view.tail).toBe(text);
  });

  it("shows an output that fits as it is", () => {
    expect(shapeCommandOutput("done\n", 9_000)).toBeUndefined();
  });

  it("leaves out the frames of a progress bar and still counts lines and characters of the raw text", () => {
    const bar = `${Array.from({ length: 200 }, (_, at) => `fetching ${at}%`).join("\r")}\n`;
    const text = lines(400) + bar + lines(2_000) + bar + lines(300);
    const view = shapeCommandOutput(text, 9_000)!;
    expect(view.tail).toContain("fetching 199%\n");
    expect(view.tail).not.toContain("fetching 198%");
    const raw = text.split("\n");
    expect(view.totalLines).toBe(raw.length - 1);
    const omitted = text.slice(view.omittedStart, view.omittedEnd);
    expect(omitted.startsWith(`${raw[view.firstOmittedLine - 1]}\n`)).toBe(true);
    expect(omitted.endsWith(`${raw[view.lastOmittedLine - 1]}\n`)).toBe(true);
  });
});

describe("collapseCarriageReturns", () => {
  it("keeps the last frame that says something, line ends and the number of lines", () => {
    expect(collapseCarriageReturns("10%\r55%\r100%\r   \nok\r\n")).toBe("100%\nok\r\n");
    expect(collapseCarriageReturns("plain\n")).toBe("plain\n");
  });
});

describe("spillCommandOutput", () => {
  it("saves the raw output, frames included, and names the range that is not shown", async () => {
    const bar = `${"working\r".repeat(500)}finished\n`;
    const output = bar + lines(3_000);
    const options = { ...spill, budget: 3_000, readLimitBytes: 1e7 };
    const { text, savedTo } = await spillCommandOutput(new LocalSandbox(root), output, options);
    expect(readFileSync(path.join(root, savedTo!), "utf8")).toBe(output);
    expect(text).toMatch(/\[… \d+ chars omitted \(lines \d+-\d+ of 3001\) …\]/u);
    expect(text).toContain("finished\n");
    expect(text).not.toContain("working\rworking");
  });

  it("shows an output whole when only frames made it long", async () => {
    const output = `${"working\r".repeat(2_000)}finished\n`;
    const options = { ...spill, budget: 3_000, readLimitBytes: 1e7 };
    expect(await spillCommandOutput(new LocalSandbox(root), output, options)).toEqual({
      text: "finished\n",
    });
  });
});

describe("a run counts which saved outputs were opened again", () => {
  const run = async (reads: boolean) => {
    const replies: ((request: ModelRequest) => ModelResponse)[] = [
      () => call("1", "seq 1 4000"),
      ({ messages }) => {
        const saved = /saved to (\S+\.txt)/u.exec(String(messages.at(-1)?.content))?.[1];
        return reads ? call("2", `sed -n '900,905p' ${saved}`) : { content: "Done." };
      },
      () => ({ content: "Done." }),
    ];
    const tools = new ToolRegistry();
    for (const tool of createBaselineBashTools({ maxOutputChars: 2_000 })) tools.register(tool);
    const runtime = new OmegaRuntime({
      tools,
      providers: new ProviderRegistry().register({
        id: "m",
        supports: ["text"],
        generate: async (request) => replies.shift()!(request),
      }),
      sandboxFactory: async () => new LocalSandbox(root),
      approveTool: async () => ({ approved: true }),
    });
    const agent = { id: "a", name: "A", instructions: "Work.", model: "m", tools: ["shell"] };
    return (await runtime.run(agent, { input: "Count." })).metadata?.truncatedOutputs;
  };
  const call = (id: string, command: string): ModelResponse => ({
    content: "",
    toolCalls: [{ id, name: "shell", arguments: { command } }],
  });

  it("opened", async () => {
    expect(await run(true)).toEqual({ saved: 1, reread: 1 });
  });
  it("never opened", async () => {
    expect(await run(false)).toEqual({ saved: 1, reread: 0 });
  });
});
