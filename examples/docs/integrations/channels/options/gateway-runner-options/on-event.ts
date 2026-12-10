// GatewayRunnerOptions.onEvent: one telemetry event per step. A throwing sink changes nothing.
import { createGatewayRunner, type GatewayLogEvent } from "@omega/gateway";

export async function main() {
  const log: string[] = [];
  const runner = createGatewayRunner({
    brain: {
      runTurn: async ({ text }) => (text === "boom" ? Promise.reject(new Error("no model")) : "ok")
    },
    authorize: (source) => source.userId !== "stranger",
    onEvent: (event: GatewayLogEvent) => {
      log.push(event.kind === "replied" ? `replied ${event.chars}` : event.kind); // (1)
      throw new Error("the log sink is down"); // (2)
    }
  });
  const source = { platform: "echo", chatId: "c1", userId: "u1", chatType: "dm" } as const;
  const statuses = [
    (await runner.handle({ source, text: "hi", messageId: "1" })).status,
    (await runner.handle({ source, text: "hi", messageId: "1" })).status,
    (await runner.handle({ source: { ...source, userId: "stranger" }, text: "hi" })).status,
    (await runner.handle({ source, text: "boom", messageId: "2" })).status
  ];
  return { log, statuses };
}

if (process.argv[1] === import.meta.filename) await main();
