// The built-in toolkit page's input table: the arguments each tool accepts, read from the input
// schema the tool sends to the model. A trailing `*` marks a required argument.
import { createFullAccessAgentToolkit } from "@omega/core";

export function main() {
  const { tools } = createFullAccessAgentToolkit({ enableViewImage: true });
  const lines = [`${"tool".padEnd(20)} arguments (* = required)`];
  for (const tool of tools) {
    const schema = tool.inputSchema as { properties?: object; required?: string[] };
    const required = new Set(schema.required ?? []);
    const names = Object.keys(schema.properties ?? {});
    const args = names.map((name) => (required.has(name) ? `${name}*` : name));
    let line = tool.name.padEnd(20);
    for (const [index, arg] of args.entries()) {
      const piece = ` ${arg}${index < args.length - 1 ? "," : ""}`;
      if (line.length + piece.length > 100) {
        lines.push(line);
        line = " ".repeat(20);
      }
      line += piece;
    }
    lines.push(line);
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) main();
