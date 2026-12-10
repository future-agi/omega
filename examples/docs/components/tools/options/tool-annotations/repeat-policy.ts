// ToolAnnotations.repeatPolicy (with readOnly and idempotent): answer an exact repeat without running it.
import { runAgent, tool } from "@omega/core";

export function createTools(runs: string[]) {
  const config: Record<string, string> = { theme: "light" };
  const readConfig = tool({
    name: "read_config",
    description: "Read the app's configuration.",
    inputSchema: {},
    annotations: { readOnly: true, idempotent: true, repeatPolicy: "reuse-until-mutation" }, // (1)
    execute: () => {
      runs.push("read_config");
      return { ...config };
    }
  });
  const writeConfig = tool({
    name: "write_config",
    description: "Change one configuration key.",
    inputSchema: { key: "string", value: "string" },
    execute: ({ key, value }: { key: string; value: string }) => { // (2)
      runs.push("write_config");
      config[key] = value;
      return { ...config };
    }
  });
  return [readConfig, writeConfig];
}

export async function main() {
  const runs: string[] = [];
  const result = await runAgent(
    {
      name: "Config helper",
      instructions: "Read the configuration before and after you change it.",
      model: "openai:gpt-4o-mini",
      tools: createTools(runs)
    },
    "Switch the theme to dark."
  );
  return { result, runs };
}

if (process.argv[1] === import.meta.filename) await main();
