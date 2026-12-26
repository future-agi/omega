/** What the person allowed for the chat is the same in every view: on a card, taken back with `/approve revoke`, cleared. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ToolCall,
} from "@omega/core";
import { afterEach, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";

const LINE = "chmod 777 a.txt";
const folders: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  while (folders.length > 0) rmSync(folders.pop()!, { recursive: true, force: true });
});

/** "run it" runs the line, "what is allowed" asks for the safety status. Each message gets one call. */
class Calls implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  heard = "";
  private readonly made = new Set<string>();
  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.heard = JSON.stringify(request.messages);
    const call = (id: string, name: string, args: object): ModelResponse => {
      this.made.add(id);
      return { content: "", toolCalls: [{ id, name, arguments: args } as ToolCall] };
    };
    if (this.heard.includes("what is allowed"))
      return this.made.has("status") ? { content: "ok" } : call("status", "safety_status", {});
    return this.made.has("run")
      ? { content: "ok" }
      : call("run", "terminal_exec", { command: LINE });
  }
}

const VIEWS = [
  "/permissions grants",
  "/permissions queue",
  "/sandbox",
  "/status",
  "/config",
  "/verbose",
  "/debug",
  "/permissions",
  "/context",
];

it.each([
  ["after a yes for the chat", [], true],
  ["after /approve revoke", [`/approve revoke ${LINE}`], false],
  ["after /approve clear", ["/approve clear"], false],
] as const)(
  "every view tells the truth %s",
  async (_name, then, stands) => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-allowed-views-")));
    folders.push(root);
    const workspace = path.join(root, "shop");
    mkdirSync(workspace);
    writeFileSync(path.join(workspace, "a.txt"), "none\n");
    vi.stubEnv("OMEGA_HOME", path.join(root, "omega"));
    recordDirectoryTrustDecision({
      workspaceRoot: workspace,
      decision: "trusted",
      sessionId: "s",
      env: process.env,
    });
    const provider = new Calls();
    let out = "";
    let cards = 0;
    await chatCommand(["--model", "fixture", "--session", "views", "--no-society-auto"], {
      stdout: { write: (text: string) => ((out += text), true) },
      isTty: false,
      provider,
      memory: new InMemoryMemoryStore(),
      workspace,
      env: process.env,
      stdin: (async function* () {
        yield* [
          "run it",
          ...then,
          ...VIEWS,
          "/approve cargo build",
          "/approve revoke cargo build",
          "what is allowed",
          "/exit",
        ];
      })(),
      confirm: async (request) => {
        cards += 1;
        void request.onApprovalScope?.("session");
        return true;
      },
    });
    expect(cards).toBe(1);

    const all = (pattern: RegExp): string[] =>
      [...out.matchAll(pattern)].map(([, found]) => found!);
    // /permissions grants and queue, /sandbox
    expect(all(/session approvals {2}: (.*)/gu)).toEqual(
      Array(2).fill(stands ? `exactly: ${LINE}` : "none"),
    );
    expect(all(/session approvals (\d+)/gu)).toEqual([stands ? "1" : "0"]);
    // /status, /config, /context, /debug
    const operator = all(/^ *operator *: (.*)/gmu);
    expect(operator).toHaveLength(4);
    for (const line of operator)
      expect(/approvals=(\d+)/u.exec(line)?.[1] ?? "0").toBe(stands ? "1" : "0");
    // /verbose shows the whole state, and /permissions names each answer once
    expect(all(/^ *verbose: .*approvedCommands=([^·]*) ·/gmu)).toEqual([
      stands ? `exactly: ${LINE}` : "",
    ]);
    expect(/^ *verbose: .*$/mu.exec(out)?.[0].split(LINE)).toHaveLength(stands ? 2 : 1);
    expect(all(/Allowed without asking this session: (.*)/gu)).toEqual([
      stands ? `exactly: ${LINE} (/approve clear ends all of it)` : "none",
    ]);
    // the answer to /approve, and what the model hears
    expect(out).toMatch(new RegExp(`cargo build.*approvals=${stands ? 2 : 1}`, "u"));
    const heard = provider.heard.replaceAll("\\", "");
    expect(heard).toContain(
      `"sessionApprovedShellPrefixes":{"count":${stands ? 1 : 0},"prefixes":[${stands ? `"${LINE}"` : ""}]`,
    );
    expect(heard).toContain(`"allowedInChat":[${stands ? `"exactly: ${LINE}"` : ""}]`);
  },
  60_000,
);
