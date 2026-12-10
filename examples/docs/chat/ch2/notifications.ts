// "Get told when work finishes" on the customize page. Line mode saves the settings in
// notifications.session: turn off the per-turn notification and set a hook. Then the full-screen
// terminal's notification router, the one it runs for every event, reads those saved settings: a
// finished turn stays quiet, and a finished background lane runs the hook. Run from the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/chat/ch2/notifications.ts
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ChatSession, REPO, at, makeWorkspace, type ChatRecord } from "./chat-driver.ts";

export const HOOK = fileURLToPath(new URL("./notify-hook.ts", import.meta.url));
export const SESSION = new URL("./notifications.session", import.meta.url);

/** The session's lines, with the hook and its log named by their absolute paths in this run. */
export function sessionLines(log: string): string[] {
  const paths: Record<string, string> = { "notify-hook.ts": HOOK, "notifications.log": log };
  return readFileSync(SESSION, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => line.split(" ").map((word) => paths[word] ?? word).join(" "));
}

interface NotifyRouterModule {
  createNotifyRouter(deps: {
    loadSettings: () => unknown;
    writeTerminal?: (decision: unknown) => void;
  }): (event: Record<string, unknown>) => { message: string } | undefined;
  fileNotifySettingsStore(file: string): { load: () => unknown };
}

async function waitForFile(file: string, timeoutMs = 10_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(file)) return readFileSync(file, "utf8");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return "";
}

export async function main() {
  const ws = makeWorkspace();
  const log = join(ws.project, "notifications.log");
  try {
    const chat = ChatSession.start(ws);
    const receipts: { line: string; record: ChatRecord }[] = [];
    try {
      for (const line of sessionLines(log)) {
        receipts.push({ line, record: await chat.command(line) });
      }
    } finally {
      await chat.close();
    }
    const settingsFile = join(ws.home, ".omega", "notify-settings.json");
    const settings = JSON.parse(readFileSync(settingsFile, "utf8")) as Record<string, unknown>;

    const sinks = (await import(pathToFileURL(join(REPO, "packages/cli/dist/chat/notify-sinks.js")).href)) as NotifyRouterModule;
    const route = sinks.createNotifyRouter({
      loadSettings: sinks.fileNotifySettingsStore(settingsFile).load,
      writeTerminal: () => undefined
    });
    const turn = route({ kind: "turn-complete", elapsedMs: 42_000, toolCalls: 3, replyPreview: "Done." });
    const cancelled = route({ kind: "lane-settled", laneId: "bg-2", status: "cancelled", task: "draft CONTRIBUTING.md" });
    const lane = route({ kind: "lane-settled", laneId: "bg-1", status: "done", task: "summarize README.md" });
    const logged = await waitForFile(log);
    return { receipts, settings, turn, cancelled, lane, logged, log };
  } finally {
    ws.cleanup();
  }
}

/** The lines the page prints. */
export function describe(run: Awaited<ReturnType<typeof main>>): string[] {
  const hook = (run.settings["notifyCommand"] as string[]).map((part) =>
    part === HOOK ? "notify-hook.ts" : part === run.log ? "notifications.log" : part
  );
  const [off, command] = run.receipts.map((entry) => entry.record);
  return [
    `/notifications off turn-complete: persisted ${at(off, "notificationsSettings.persisted")}`,
    `/notifications command ...: persisted ${at(command, "notificationsSettings.persisted")}`,
    `~/.omega/notify-settings.json: events ${JSON.stringify(run.settings["events"])}, hook ${hook.join(" ")}`,
    `a turn completes: ${run.turn === undefined ? "no notification" : run.turn.message}`,
    `lane bg-2 is cancelled: ${run.cancelled === undefined ? "no notification" : run.cancelled.message}`,
    `lane bg-1 finishes: ${run.lane?.message}`,
    `notifications.log: ${run.logged.trim().replace("\t", " | ")}`
  ];
}

if (process.argv[1] === import.meta.filename) {
  for (const line of describe(await main())) console.log(line);
}
