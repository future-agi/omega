// `omega trace get` text view over a trace file this machine did not write: secret-shaped span names, kinds and ids are
// masked before they are cut for display, while `--json` prints the events as read. Synthetic values only, built at run
// time so no credential-shaped literal sits in the source.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { REDACTED_PLACEHOLDER } from "@omega/core";
import { traceCommand } from "./trace-command.js";

const GITHUB_SHAPED = ["gh", "p_", "Synthetic0Value1For2Mask3Test4"].join("");
const PROVIDER_SHAPED = ["s", "k-", "synthetic0value1for2mask3test4"].join("");

const event = (id: string, seconds: number, kind: string, data: Record<string, unknown> = {}) => ({
  id, traceId: "foreign", runId: "foreign", kind, timestamp: new Date(Date.UTC(2026, 0, 1) + seconds * 1000).toISOString(), data
});

async function withTraceFile(events: readonly unknown[], run: (file: string) => Promise<void>) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-trace-mask-"));
  try {
    const file = path.join(dir, "foreign-trace.json");
    await writeFile(file, JSON.stringify({ events }));
    await run(file);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function get(file: string, ...extra: string[]) {
  let text = "";
  const code = await traceCommand(["get", "foreign", "--trace-file", file, ...extra], { stdout: { write: (chunk) => { text += chunk; } } });
  return { code, text };
}

describe("trace get text view over a foreign trace file", () => {
  it("trace get text view masks a secret-shaped span name from a foreign trace file", async () => {
    await withTraceFile([event("root", 1, "run.started"), event("step", 2, "tool.finished", { parentId: "root", name: GITHUB_SHAPED, ok: true })], async (file) => {
      const shown = await get(file);
      expect(shown.code).toBe(0);
      expect(shown.text).not.toContain(GITHUB_SHAPED);
      expect(shown.text).toContain(`tool.finished  ${REDACTED_PLACEHOLDER} ok`);
    });
  });

  it("trace get text view masks a secret-shaped kind from a foreign trace file", async () => {
    await withTraceFile([event("root", 1, `custom.${PROVIDER_SHAPED}`)], async (file) => {
      const shown = await get(file);
      expect(shown.code).toBe(0);
      expect(shown.text).not.toContain(PROVIDER_SHAPED);
      expect(shown.text).toContain(`custom.${REDACTED_PLACEHOLDER}`);
    });
  });

  it("trace get text view masks a secret-shaped event id from a foreign trace file", async () => {
    await withTraceFile([event(`span-${GITHUB_SHAPED}`, 1, "run.started")], async (file) => {
      const shown = await get(file);
      expect(shown.code).toBe(0);
      expect(shown.text).not.toContain(GITHUB_SHAPED);
      expect(shown.text.startsWith(`span-${REDACTED_PLACEHOLDER}  `)).toBe(true);
    });
  });

  it("trace get text view masks a secret-shaped kind before cutting it, so no leading part of it prints", async () => {
    const kind = `${"k".repeat(60)}.${PROVIDER_SHAPED}`;
    await withTraceFile([event("root", 1, kind)], async (file) => {
      const shown = await get(file);
      expect(shown.code).toBe(0);
      expect(shown.text).not.toContain(PROVIDER_SHAPED.slice(0, 8));
      expect(shown.text).toContain(`${"k".repeat(60)}.${REDACTED_PLACEHOLDER}`);
    });
  });

  it("trace get text view masks a secret-shaped value split by characters a terminal shows as nothing", async () => {
    const split = (value: string, mark: string) => `${value.slice(0, 6)}${mark}${value.slice(6)}`;
    const events = [
      event("root", 1, `custom.${split(PROVIDER_SHAPED, "\u200b")}`),
      event("step", 2, "tool.finished", { parentId: "root", name: split(GITHUB_SHAPED, "\u00ad"), ok: true }),
      event(`span-${split(GITHUB_SHAPED, "\u001b[0m")}`, 3, "run.completed")
    ];
    await withTraceFile(events, async (file) => {
      const shown = await get(file);
      expect(shown.code).toBe(0);
      // What a terminal shows: escape sequences and invisible characters drop out of the rendered line.
      const rendered = shown.text.replace(/\u001b\[[0-9;]*[A-Za-z]/g, "").replace(/[\u200b\u00ad]/g, "");
      expect(rendered).not.toContain(PROVIDER_SHAPED);
      expect(rendered).not.toContain(GITHUB_SHAPED);
      expect(rendered.split(REDACTED_PLACEHOLDER)).toHaveLength(4);
    });
  });

  it("trace get --json output prints the events as read", async () => {
    const events = [event("root", 1, `custom.${PROVIDER_SHAPED}`), event("step", 2, "tool.finished", { parentId: "root", name: GITHUB_SHAPED, ok: true })];
    await withTraceFile(events, async (file) => {
      const shown = await get(file, "--json");
      expect(shown.code).toBe(0);
      expect(shown.text).toBe(`${JSON.stringify({ traceId: "foreign", events, remaining: 0 }, null, 2)}\n`);
    });
  });

  it("trace get text view prints text with no secret shape as it reads", async () => {
    await withTraceFile([event("root", 1, "run.started"), event("step", 2, "tool.finished", { parentId: "root", name: "file_read", ok: false })], async (file) => {
      const shown = await get(file);
      expect(shown.code).toBe(0);
      expect(shown.text).toBe(`root  ${event("", 1, "").timestamp}  run.started\n  step  ${event("", 2, "").timestamp}  tool.finished  file_read failed\n`);
    });
  });
});
