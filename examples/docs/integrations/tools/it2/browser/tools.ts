// The browser tools, how each is annotated, what its description tells the model, and the arguments
// each one takes. Building them starts no browser: the provider launches one on the first call that
// needs a page.
import { createOmegaBrowserTools } from "@omega/browser-tools-provider";

interface ArgSchema {
  type?: string;
  enum?: string[];
  oneOf?: ArgSchema[];
  items?: ArgSchema;
}

function typeOf(arg: ArgSchema): string {
  if (arg.enum) return arg.enum.join("|");
  if (arg.oneOf) return arg.oneOf.map(typeOf).join("|");
  if (arg.type === "array" && arg.items) return `${typeOf(arg.items)}[]`;
  return arg.type ?? "any";
}

// Joins items with sep into lines of at most `width` characters.
function wrap(items: string[], sep: string, width: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const item of items) {
    const joined = line ? `${line}${sep}${item}` : item;
    if (line && joined.length > width) {
      lines.push(`${line}${sep.trimEnd()}`);
      line = item;
    } else line = joined;
  }
  return [...lines, line];
}

export async function main() {
  const tools = createOmegaBrowserTools(); // (1)
  const gates = new Set(
    tools.map(({ annotations: a }) => `risk ${a?.risk}, approval ${a?.approval?.mode}`)
  );
  const lines = [`${tools.length} tools, every one ${[...gates].join("; ")}`];
  for (const tool of tools) {
    lines.push(`${tool.name} (${tool.annotations?.readOnly ? "read-only" : "acts on the page"})`);
    const sentence = tool.description.split(/(?<=[.!?])(?<!e\.g\.)\s+(?=[A-Z])/)[0]!; // (2)
    lines.push(...wrap(sentence.split(" "), " ", 94).map((line) => `  ${line}`));
    const schema: { properties?: Record<string, ArgSchema>; required?: string[] } =
      tool.inputSchema;
    const required = new Set(schema.required ?? []);
    const args = Object.entries(schema.properties ?? {}).map(
      ([name, arg]) => `${name}${required.has(name) ? "*" : ""}: ${typeOf(arg)}` // (3)
    );
    lines.push(...wrap(args, ", ", 88).map((line, i) => `${i ? "        " : "  args: "}${line}`));
  }
  for (const line of lines) console.log(line);
  return tools;
}

if (process.argv[1] === import.meta.filename) await main();
