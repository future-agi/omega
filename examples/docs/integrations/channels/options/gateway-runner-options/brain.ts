// GatewayRunnerOptions.brain: what runTurn receives, and what the sender sees when it throws.
import { createGatewayRunner, ERROR_REPLY, type GatewayBrain } from "@omega/gateway";

export async function main() {
  const seen: unknown[] = [];
  const brain: GatewayBrain = {
    async runTurn(input) {
      seen.push({ ...input }); // (1)
      if (input.text === "crash") throw new Error("model timed out");
      return `You said: ${input.text}`;
    }
  };
  const errors: string[] = [];
  const runner = createGatewayRunner({
    brain,
    authorize: () => true,
    onEvent: (event) => { if (event.kind === "error") errors.push(event.error); }
  });
  const source = { platform: "telegram", chatId: "5501", userId: "42", chatType: "dm" } as const;
  const ok = await runner.handle({ source, text: "hello", messageId: "7" });
  const failed = await runner.handle({ source, text: "crash", messageId: "8" }); // (2)
  return { seen, ok, failed, errors, errorReply: ERROR_REPLY };
}

if (process.argv[1] === import.meta.filename) await main();
