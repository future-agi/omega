// The terminal agent's toolbox, shown on chat/index: `/tools` lists every built-in tool the chat can
// offer its model, grouped here by what the tool works on, and `/forge` says whether the agent may
// build tools of its own this session. The browser tools are listed only where Playwright's Chromium
// or a supported Chrome, Chromium or Edge is installed, so the printed counts leave them out and the
// output is the same on every machine. Offline, on the echo backend; neither command makes a model
// turn. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/chat/ch1/toolbox.ts
import { cleanEnv, omega, records, sandbox } from "./chat-cli.ts";

type Tool = { readonly name: string; readonly readOnly: boolean };

/** The groups, first match wins. */
const GROUPS: readonly (readonly [label: string, test: RegExp])[] = [
  ["memory", /^(remember|recall|forget|memory_status)$/],
  ["status", /_status$/],
  ["teams", /task_tree|society|background|wide_research/],
  ["web", /^(web_|fetch_url)/],
  ["shell", /^(terminal_exec|shell)$/],
  ["discovery", /^tool_search$/],
  ["files", /./]
];

export function group(tools: readonly Tool[]): string[] {
  return GROUPS.map(([label]) => {
    const names = tools.filter((tool) => GROUPS.find(([, first]) => first.test(tool.name))![0] === label).map((t) => t.name);
    return `  ${label.padEnd(10)} ${String(names.length).padStart(2)}  ${names.join(", ")}`;
  });
}

/** The browser tools: present only when a browser is installed. */
export const isBrowserTool = (tool: Tool): boolean => /^browser_/.test(tool.name);

export async function main() {
  // Two launches, each in its own project and home, so they share no session store.
  const [toolsBox, forgeBox] = [sandbox(), sandbox()];
  try {
    const [tools, forge] = await Promise.all([
      omega(["chat", "--backend", "echo", "--json"], {
        cwd: toolsBox.project,
        env: cleanEnv(toolsBox.home, { OMEGA_OFFLINE: "" }),
        input: "/tools\n"
      }),
      omega(["chat", "--backend", "echo", "--json", "--forge-tools"], {
        cwd: forgeBox.project,
        env: cleanEnv(forgeBox.home, { OMEGA_OFFLINE: "" }),
        input: "/forge\n"
      })
    ]);
    const list = records(tools.stdout).find((r) => r.command === "tools" || Array.isArray(r.tools))!;
    const status = records(forge.stdout).find((r) => r.forge)!.forge;
    const offered = (list.tools as Tool[]).filter((tool) => !isBrowserTool(tool));
    const browser = (list.tools as Tool[]).filter(isBrowserTool);
    const readOnly = offered.filter((tool) => tool.readOnly).length;
    const lines = [
      '$ echo "/tools" | omega chat --backend echo --json',
      `  ${offered.length} built-in tools, ${readOnly} of them read-only, plus the browser tools when a browser is installed`,
      ...group(offered),
      '$ echo "/forge" | omega chat --backend echo --json --forge-tools',
      `  enabled=${status.enabled}  tools: ${status.tools.join(", ")}`,
      `  adoption: ${status.adoptionModel}`,
      `  safety: ${status.safety}`
    ];
    for (const line of lines) console.log(line);
    return { lines, tools: list.tools as Tool[], offered, browser, total: list.total as number, forge: status };
  } finally {
    toolsBox.dispose();
    forgeBox.dispose();
  }
}

if (process.argv[1] === import.meta.filename) await main();
