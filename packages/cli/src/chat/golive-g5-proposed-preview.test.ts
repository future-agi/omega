import { expect, it } from "vitest";
import { createPromptWorkflowSlashCommands } from "./prompt-workflow-surface.js";
import { createRetrySlashCommand } from "./retry-surface.js";

function capture() {
  const chunks: string[] = [];
  return { io: { stdout: { write(value: string) { chunks.push(value); return true; } } }, text: () => chunks.join("") };
}

it.each(["/review", "/code-review", "/security-review", "/simplify", "/commit", "/branch"])("CHAT-LINE-003 global JSON executes %s, inline JSON still previews", async (name) => {
  for (const inline of [false, true]) {
    const out = capture();
    const ctx = { pendingTurnInput: undefined as string | undefined };
    const command = createPromptWorkflowSlashCommands<typeof ctx>({ io: out.io, json: true }).find((row) => row.name === name)!;
    await command.run(`${name} fixture${inline ? " --json" : ""}`, ctx);
    if (inline) expect(ctx.pendingTurnInput).toBeUndefined();
    else expect(ctx.pendingTurnInput).toContain("fixture");
    const receipt = JSON.parse(out.text()).promptWorkflowPreview;
    expect(receipt.execution).toEqual({ status: inline ? "preview" : "queued", modelTurn: !inline, pendingTurnQueued: !inline });
    for (const field of ["protocol", "command", "invokedAs", "workflow", "args", "prompt", "execution", "safety", "next"]) expect(receipt).toHaveProperty(field);
  }
});

it("CHAT-LINE-003 retry JSON framing preserves history and all receipt fields", async () => {
  for (const inline of [false, true]) {
    const out = capture();
    const ctx = { pendingTurnInput: undefined as string | undefined };
    const history = [{ role: "user" as const, content: "fixture task" }, { role: "assistant" as const, content: "fixture reply" }];
    const command = createRetrySlashCommand<typeof ctx>({ io: out.io, json: true, getHistory: () => history });
    await command.run(`/retry${inline ? " --json" : ""}`, ctx);
    expect(ctx.pendingTurnInput).toBe(inline ? undefined : "fixture task");
    expect(history).toHaveLength(2);
    const receipt = JSON.parse(out.text()).retry;
    expect(receipt).toMatchObject({ status: inline ? "preview" : "queued", execution: { modelTurn: !inline, pendingTurnQueued: !inline, historyMutation: "append-new-attempt" } });
    for (const field of ["protocol", "command", "invokedAs", "ok", "status", "mode", "replay", "execution", "safety", "recovery", "next"]) expect(receipt).toHaveProperty(field);
  }
});
