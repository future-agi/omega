import { expect, vi } from "vitest";

/** A terminal transcript fixture has no buffered answers: the driver submits one line at a time. */
export function manualChatInput() {
  const eof = { done: true, value: undefined } as const;
  let pending: ((result: IteratorResult<string>) => void) | undefined;
  let closed = false;
  const stdin: AsyncIterable<string> = {
    [Symbol.asyncIterator]: () => ({
      next() {
        if (closed) return Promise.resolve(eof);
        return new Promise<IteratorResult<string>>((resolve) => { pending = resolve; });
      }
    })
  };
  const waitForRead = () => vi.waitFor(() => expect(pending, "chat is reading stdin").toBeDefined(), { interval: 5, timeout: 10_000 });
  return {
    stdin,
    waitForRead,
    async submit(value: string) {
      await waitForRead();
      const accept = pending!;
      pending = undefined;
      accept({ done: false, value });
    },
    close() {
      closed = true;
      pending?.(eof);
      pending = undefined;
    }
  };
}

const setupWizardAnswers = [
  ["Provider/backend", "anthropic"],
  ["Default model", "claude-opus-4-1"],
  ["Max transient retries", "3"],
  ["Plain/raw rendering", "yes"],
  ["Terminal title", ""],
  ["Terminal theme", ""],
  ["Compact statusline", ""],
  ["Terminal keymap", ""],
  ["Vim mode", ""],
  ["Project learning enabled", "no"],
  ["Pre-action deny for mutating tools", "yes"],
  ["Token budget per session", "120000"],
  ["USD budget per session", "9.5"],
  ["Project instructions / done criteria", "Always run focused tests before handoff"],
  ["Build command", "pnpm build"],
  ["Test command", "pnpm test"],
  ["Lint command", "pnpm lint"],
  ["MCP/tool policy", "configured"],
  ["Subagent/background policy", "manual-researcher-coder"],
  ["Sandbox/read roots", "., docs"],
  ["Realtime/session policy", ""],
  ["Notification policy", ""],
  ["Setup smoke preference", ""],
  ["Run setup verification receipts", "yes"],
  ["Write this config", "yes"]
] as const;

/** Wait for a newly displayed question, not just the fact that stdin has a pending reader. */
export async function answerSetupWizard(input: ReturnType<typeof manualChatInput>, output: () => string): Promise<void> {
  let start = output().length;
  await input.submit("/setup wizard");
  for (const [label, answer] of setupWizardAnswers) {
    await vi.waitFor(() => {
      const lastLine = output().slice(start).split("\n").at(-1)?.trim();
      expect(lastLine, `live wizard question: ${label}`).toEqual(expect.stringMatching(/›$/));
      expect(lastLine?.startsWith(`${label} `), `live wizard question: ${label}`).toBe(true);
    }, { interval: 5, timeout: 10_000 });
    start = output().length;
    await input.submit(answer);
  }
}
