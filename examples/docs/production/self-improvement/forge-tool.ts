// Self-improvement: the tool forge as a tool. `createForgeTool` offers a forge to the model as
// `forge_tool`; the forge writes a tool and its tests, runs the tests, and adopts the tool only if
// they pass.
import { RuntimeToolForge, createForgeTool, type IterativeCodegenPort } from "@omega/core";

export function codeWriter(expected: unknown): IterativeCodegenPort {
  return { // (1)
    generate: () => ({
      code: "function parse_csv_row(input) { return { fields: String(input.row).split(',') }; }",
      description: "Split one CSV row into its fields.",
      tests: [
        { name: "splits", input: { row: "a,b" }, assertion: "equals", expected: expected as never }
      ],
      inputSchema: { row: { type: "string" } }
    })
  };
}

export async function main() {
  const forge = new RuntimeToolForge({
    codegen: codeWriter({ fields: ["a", "b"] }),
    maxForgesPerRun: 2
  });
  const forgeTool = createForgeTool({ forge }); // (2)
  const call = (input: Record<string, string>) => forgeTool.execute(input as never, {} as never);

  const adopted = await call({ capability: "parse csv row", reason: "no tool reads CSV" }); // (3)
  const forged = forge.getRegisteredTool("parse_csv_row");
  const output = await forged?.execute({ row: "A-1042,shipped" } as never, {} as never);
  const refused = await call({ capability: "" }); // (4)

  const failing = new RuntimeToolForge({
    codegen: codeWriter({ fields: ["wrong"] }),
    maxIterations: 2
  });
  const rejected = await createForgeTool({ forge: failing }).execute(
    { capability: "parse csv row" } as never,
    {} as never
  ); // (5)

  const brief = (result: unknown) => {
    const r = result as { ok: boolean; adopted: boolean; forgesUsed: number };
    return `ok ${r.ok}, adopted ${r.adopted}, forges used ${r.forgesUsed}`;
  };
  const lines = [
    `forge_tool:        ${brief(adopted)}`,
    `parse_csv_row:     ${JSON.stringify(output)}`,
    `empty capability:  ${brief(refused)}`,
    `failing self-test: ${brief(rejected)}`
  ];
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
