/** The last characters of a line that Omega composed are shown, also when a saved key begins with them; keys and longer starts of them are not. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { FilePermissionStore, type PermissionRequestRecord } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  consentText,
  laidOutLine,
  laidOutWholeLine,
  printableWholeLine,
  wrapWholeLines,
} from "./consent-text.js";
import { maskForDisplay, maskWholeLine } from "./environment-variable-name.js";
import { permissionsCommand } from "./permissions-command.js";

const HIDDEN = "[redacted]";
/** Made up: the key Omega makes for the saved approvals, and one of a provider. */
const OWN = `2f${"7c91be04".repeat(8)}`.slice(0, 64);
const SAVED = `sk-${"made-up-".repeat(5)}9`;
let home: string;

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-whole-line-"));
  writeFileSync(path.join(home, "approval-rules.key"), `${OWN}\n`, { mode: 0o600 });
  writeFileSync(path.join(home, "openai.key"), `${SAVED}\n`, { mode: 0o600 });
  vi.stubEnv("OMEGA_HOME", home);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe.each([
  ["Omega's own", OWN],
  ["a provider's", SAVED],
])("a line that Omega composed, with %s key saved", (_whose, key) => {
  const line = (end: string): string =>
    `run=run_cli_aaaaaaaaaaaaaaaaaaaaaaaaaaaa1 call=call_${end}`;

  it("keeps an end of fewer than eight characters that the key begins with", () => {
    for (const length of [1, 2, 7]) {
      const text = line(key.slice(0, length));
      for (const shown of [maskWholeLine, laidOutWholeLine, printableWholeLine])
        expect(shown(text)).toBe(text);
    }
  });

  it("hides eight characters or more of the key at the end, and a whole key anywhere", () => {
    for (const length of [8, 9, 20, key.length - 1, key.length]) {
      const shown = maskWholeLine(line(key.slice(0, length)));
      expect(shown).toContain(HIDDEN);
      expect(shown).not.toContain(key.slice(0, 8));
    }
    expect(maskWholeLine(`key ${key} saved, call=call_1`)).toBe(`key ${HIDDEN} saved, call=call_1`);
  });

  it("changes nothing for a text that may have been cut: one character of the key is hidden there", () => {
    const text = line(key.slice(0, 1));
    for (const shown of [maskForDisplay, laidOutLine, consentText])
      expect(shown(text)).toBe(line(HIDDEN));
  });
});

it("rows for a terminal keep the end of the last line too", () => {
  const text = "run=run_cli_aaaaaaaaaaaaaaaaaaaaaaaaaaaa1 call=call_2";
  expect(wrapWholeLines([laidOutWholeLine(text)], { isTTY: true, columns: 200 })).toBe(`${text}\n`);
  expect(wrapWholeLines([laidOutWholeLine(text)])).toBe(`${text}\n`);
  const cut = wrapWholeLines([laidOutLine(text)], { isTTY: true, columns: 200 });
  expect(cut).toBe(`${text.slice(0, -1)}${HIDDEN}\n`);
});

it("omega permissions names a call by its whole id and shows a given reason whole; the reason of a request stays as it was", async () => {
  const at = new Date(Date.now() - 60_000).toISOString();
  const call = (n: number) => ({
    runId: `run_cli_${n}`,
    sessionId: `session_cli_${n}`,
    traceId: `trace_cli_${n}`,
    callId: `call_cli_${n}`,
    requestedAt: at,
  });
  const request: PermissionRequestRecord = {
    ...call(1),
    id: "perm_cli_1",
    status: "pending",
    toolName: "terminal_exec",
    updatedAt: at,
    agentId: "agent_cli",
    reason: "Needs approval for step 2",
    risk: "high",
    arguments: { command: "ls" },
    argumentKeys: ["command"],
    callers: [call(2), call(3)],
    permissions: [
      {
        id: "terminal.execute",
        label: "Execute",
        surface: "terminal",
        grants: ["execute"],
        scope: "workspace",
        reason: "Run a command.",
        risk: "high",
        duration: "session",
      },
    ],
  };
  const project = path.join(home, "project");
  mkdirSync(project);
  const store = path.join(project, "tool-permissions.json");
  await new FilePermissionStore(store).createRequest(request);
  let out = "";
  vi.spyOn(process.stdout, "write").mockImplementation((text) => {
    out += String(text);
    return true;
  });
  const run = async (...args: string[]): Promise<string> => {
    out = "";
    expect(await permissionsCommand([...args, "--permission-store", store])).toBe(0);
    return out;
  };
  const listed = await run("list");
  expect(listed).toContain("  also for run=run_cli_2 session=session_cli_2 call=call_cli_2\n");
  expect(listed).toContain(`  Needs approval for step ${HIDDEN}\n`);
  const reason = "Asked by run_cli_aaaaaaaaaaaaaaaaaaaaaaaaaaaa1 in step ";
  const approved = await run("approve", "perm_cli_1", "--reason", `${reason}2`);
  expect(approved).toContain("Also for: run=run_cli_2 session=session_cli_2 call=call_cli_2\n");
  expect(approved).toContain(`Reason: ${reason}2\n`);
  expect(await run("grants")).not.toContain(HIDDEN);
});
