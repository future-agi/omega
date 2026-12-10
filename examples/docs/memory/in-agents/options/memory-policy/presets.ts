// The memory presets of agent(): each string expands to a full MemoryPolicy on the agent's spec.
import { agent } from "@omega/core";

const PRESETS = ["session", "workspace", "personal", "enterprise", "off", true, false] as const;

export async function main() {
  const lines: string[] = [];
  for (const preset of PRESETS) {
    const { spec } = agent({ name: "Helper", instructions: "Help.", memory: preset });
    lines.push(`${JSON.stringify(preset)}: ${JSON.stringify(spec.memory)}`);
  }
  console.log(lines.join("\n"));
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
