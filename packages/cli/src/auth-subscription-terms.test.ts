// X03 (FR-01): the subscription terms notice wraps to the terminal it is printed on, and a caller that can
// ask (an injected prompt, the chat TUI's terms card) gets the notice with its question and never the
// "Re-run interactively" refusal. Local seams only: no browser, no network, a temporary store.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OmegaConnectStore } from "./connect/store.js";
import { SUBSCRIPTION_TERMS_NOTICE, authCommand, formatSubscriptionTermsNotice, loginViaOAuth, type AuthCommandIo } from "./auth-command.js";

function sink(shape: { readonly isTTY?: boolean; readonly columns?: number } = {}): { stream: AuthCommandIo["stdout"]; text: () => string } {
  const chunks: string[] = [];
  return { stream: { ...shape, write: (v: string) => (chunks.push(v), true) }, text: () => chunks.join("") };
}

/** The notice's rows as printed: from the `⚠` row to the first blank row. */
function noticeRows(text: string): string[] {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => line.includes("⚠ "));
  expect(start, text).toBeGreaterThanOrEqual(0);
  const rows: string[] = [];
  for (let i = start; i < lines.length && lines[i]!.trim().length > 0 && !lines[i]!.includes("Type 'yes'"); i += 1) rows.push(lines[i]!);
  return rows;
}

/** Wrapped to `columns`: no row reaches the last column, none breaks early, the words are the notice in order. */
function expectWrappedTo(rows: readonly string[], columns: number): void {
  expect(rows.map((row) => row.trim()).join(" ")).toBe(`⚠ ${SUBSCRIPTION_TERMS_NOTICE}`);
  for (const row of rows) expect(row.length, row).toBeLessThanOrEqual(columns - 1);
  for (let i = 0; i + 1 < rows.length; i += 1) {
    const nextWord = rows[i + 1]!.trim().split(" ")[0]!;
    expect(rows[i]!.length + 1 + nextWord.length, `row ${i} breaks early at ${columns} columns:\n${rows.join("\n")}`).toBeGreaterThan(columns - 1);
  }
  expect(rows[0]!.startsWith("  ⚠ ")).toBe(true);
  for (const row of rows.slice(1)) expect(row.startsWith("    ")).toBe(true);
}

describe("the subscription terms notice (X03)", () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-terms-"));
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  for (const columns of [60, 80]) {
    it(`a ${columns}-column terminal with nobody to ask gets the notice wrapped to ${columns} columns, then the one-line refusal on stderr`, async () => {
      const out = sink({ isTTY: true, columns });
      const err = sink();
      const code = await authCommand(["login", "--openai", "--oauth"], {
        stdout: out.stream,
        stderr: err.stream,
        env: {} as NodeJS.ProcessEnv,
        store: new OmegaConnectStore({ dir: home }),
        isTty: false
      });
      expect(code).toBe(1);
      expectWrappedTo(noticeRows(out.text()), columns);
      expect(err.text()).toBe("    Refusing without acknowledgment. Re-run interactively, pass `--accept-subscription-terms`, or use `--api-key`.\n");
    });

    it(`a ${columns}-column terminal that can answer gets the wrapped notice inside the question; the prompt also gets it unwrapped`, async () => {
      const asked: { question: string; notice: string | undefined }[] = [];
      const out = sink({ isTTY: true, columns });
      let browser = 0;
      const code = await loginViaOAuth(new OmegaConnectStore({ dir: home }), "openai", {
        stdout: out.stream,
        isTty: true,
        prompt: async (question, opts) => { asked.push({ question, notice: opts?.notice }); return "no"; },
        openBrowser: () => { browser += 1; }
      });
      expect(code).toBe(1);
      expect(asked).toHaveLength(1);
      expect(asked[0]!.notice).toBe(SUBSCRIPTION_TERMS_NOTICE);
      expect(asked[0]!.question.endsWith("\n    Type 'yes' to acknowledge and continue: ")).toBe(true);
      expectWrappedTo(noticeRows(asked[0]!.question), columns);
      expect(out.text()).toBe("    Not acknowledged; nothing changed.\n");
      expect(browser).toBe(0);
    });
  }

  it("with no terminal width (a pipe or a log) the notice is one line, never hard-wrapped at a fixed width", async () => {
    const out = sink();
    await authCommand(["login", "--openai", "--oauth"], {
      stdout: out.stream,
      stderr: sink().stream,
      env: {} as NodeJS.ProcessEnv,
      store: new OmegaConnectStore({ dir: home }),
      isTty: false
    });
    expect(out.text()).toBe(`\n  ⚠ ${SUBSCRIPTION_TERMS_NOTICE}\n`);
  });

  it("io.columns wins over the stream's width", async () => {
    const out = sink({ isTTY: true, columns: 200 });
    await authCommand(["login", "--openai", "--oauth"], {
      stdout: out.stream,
      stderr: sink().stream,
      env: {} as NodeJS.ProcessEnv,
      store: new OmegaConnectStore({ dir: home }),
      isTty: false,
      columns: 60
    });
    expectWrappedTo(noticeRows(out.text()), 60);
  });

  it("an io that can ask (a prompt, isTty: the chat TUI's shape) is asked and is never shown the refusal", async () => {
    const out = sink();
    const err = sink();
    const code = await loginViaOAuth(new OmegaConnectStore({ dir: home }), "openai", {
      stdout: out.stream,
      stderr: err.stream,
      isTty: true,
      prompt: async () => "no",
      openBrowser: () => { throw new Error("no browser may open"); }
    });
    expect(code).toBe(1);
    expect(`${out.text()}${err.text()}`).not.toMatch(/Re-run interactively|Refusing without acknowledgment/);
  });

  it("formatSubscriptionTermsNotice: one line without a width; widths below 20 are treated as 20", () => {
    expect(formatSubscriptionTermsNotice()).toBe(`\n  ⚠ ${SUBSCRIPTION_TERMS_NOTICE}\n`);
    expect(formatSubscriptionTermsNotice(5)).toBe(formatSubscriptionTermsNotice(20));
    for (const row of formatSubscriptionTermsNotice(20).split("\n").filter((r) => r.length > 0)) {
      // A word longer than the line stands alone on its row (after the indent and the sign); no other row reaches column 20.
      expect(row.length <= 19 || row.trim().replace(/^⚠ /, "").split(" ").length === 1, row).toBe(true);
    }
  });
});
