// "Share settings with your team" on the customize page: a project's checked-in .omega/chat.config.json
// meets your own ~/.omega/config.json. The chat merges them, keeps the stricter value where the project
// asks for less safety, drops the project's MCP servers, and says so at startup. No --backend is given:
// the project's saved backend applies. Run from the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/chat/ch2/team-config.ts
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ChatSession, at, makeWorkspace, type ChatRecord } from "./chat-driver.ts";

export const USER_CONFIG = new URL("./config/user.json", import.meta.url);
export const PROJECT_CONFIG = new URL("./config/project.json", import.meta.url);

interface Warning {
  readonly path: string;
  readonly message: string;
}

export async function main() {
  const ws = makeWorkspace({ files: { ".omega/chat.config.json": readFileSync(PROJECT_CONFIG, "utf8") } });
  mkdirSync(join(ws.home, ".omega"), { recursive: true });
  writeFileSync(join(ws.home, ".omega", "config.json"), readFileSync(USER_CONFIG, "utf8"));
  const chat = ChatSession.start(ws, []);
  try {
    const config = await chat.command("/config");
    const mcp = await chat.command("/mcp");
    const warnings = chat.notices.flatMap((notice) => (at(notice, "configWarnings.warnings") ?? []) as Warning[]);
    const projectFile = JSON.parse(readFileSync(join(ws.project, ".omega", "chat.config.json"), "utf8")) as Record<string, unknown>;
    return { warnings, config, mcp, projectFile };
  } finally {
    await chat.close();
    ws.cleanup();
  }
}

/** The lines the page prints: each warning, then the settings in force. */
export function describe(run: Awaited<ReturnType<typeof main>>): string[] {
  const effective = at(run.config, "config.effective") as Record<string, unknown>;
  const operator = effective["operator"] as Record<string, unknown>;
  const budgets = effective["budgets"] as { token?: number; usd?: number };
  return [
    "startup warnings:",
    ...run.warnings.map((warning) => `  ${warning.path}: ${warning.message}`),
    "in force (/config):",
    `  backend ${effective["backend"]}, learning ${effective["learning"]}`,
    `  budgets: ${budgets.token} tokens, $${budgets.usd}`,
    `  theme ${operator["theme"]}, statusline ${operator["statusline"]}`,
    `  MCP servers: ${(at(run.mcp, "mcp.servers") as ChatRecord[]).length}`
  ];
}

if (process.argv[1] === import.meta.filename) {
  for (const line of describe(await main())) console.log(line);
}
