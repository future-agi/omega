// A stand-in model for the repair-loop options example: in the edit phase it writes the fix, in
// every other phase it answers in one line. No key and no network; it never reads a vendor API.
import type { Message, ModelProvider, ModelRequest, ModelResponse } from "@omega/core";

const FIX = "#!/usr/bin/env bash\nawk '{ s += $1 } END { print s }' invoice.txt\n";

function text(message: Message | undefined): string {
  const content = message?.content;
  return typeof content === "string" ? content : JSON.stringify(content ?? "");
}

export class ScriptedTerminalAgent implements ModelProvider {
  readonly id = "scripted-terminal-agent";
  readonly supports = ["text", "file", "event"] as const;
  calls = 0;

  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.calls += 1;
    const prompt = text(request.messages.filter((m) => m.role === "user").at(-1));
    const hasToolResult = request.messages.some((m) => m.role === "tool");
    if (prompt.includes(", edit (") && !hasToolResult) {
      return {
        content: "",
        toolCalls: [{
          id: `fix-${this.calls}`,
          name: "terminal.write_file",
          arguments: { path: "total.sh", content: FIX }
        }]
      };
    }
    return { content: "Done with this phase." };
  }
}
