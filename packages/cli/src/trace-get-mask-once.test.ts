// `omega trace get` text view on a 500-event trace: the display masker is made once for the call and shared by every
// field, and every line is the one each field's own normalise, shape-mask, register-mask and cut
// gives (zero-width, soft-hyphen and escape-split values, and a credential value from the environment, included).
// Synthetic values only, built at run time so no credential-shaped literal sits in the source.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { REDACTED_PLACEHOLDER, redactSecretsInText } from "@omega/core";
import { displayText, normalisedForDisplay } from "./display-cut.js";
import { traceCommand } from "./trace-command.js";

const GITHUB_SHAPED = ["gh", "p_", "Synthetic0Value1For2Mask3Test4"].join("");
const PROVIDER_SHAPED = ["s", "k-", "synthetic0value1for2mask3test4"].join("");
const ENVIRONMENT_VALUE = ["synthetic", "Environment", "Credential", "Value", "0042"].join("");
const ENVIRONMENT_NAME = "OMEGA_TRACE_MASK_ONCE_SYNTHETIC_API_KEY";
const split = (value: string, mark: string) => `${value.slice(0, 6)}${mark}${value.slice(6)}`;

afterEach(() => { delete process.env[ENVIRONMENT_NAME]; });

const event = (id: string, seconds: number, kind: string, data: Record<string, unknown> = {}) => ({
  id, traceId: "foreign", runId: "foreign", kind, timestamp: new Date(Date.UTC(2026, 0, 1) + seconds * 1000).toISOString(), data
});

/** 500 events: plain ones, and every tenth with a secret-shaped, invisibly split, escape-split or environment value. */
function manyEvents(): Array<ReturnType<typeof event>> {
  return Array.from({ length: 500 }, (_, index) => {
    const at = index + 1;
    switch (index % 10) {
      case 1: return event(`span-${index}-${GITHUB_SHAPED}`, at, "run.step");
      case 2: return event(`e-${index}`, at, `custom.${split(PROVIDER_SHAPED, "\u200b")}`);
      case 3: return event(`e-${index}`, at, "tool.finished", { name: split(GITHUB_SHAPED, "\u00ad"), ok: true });
      case 4: return event(`span-${split(GITHUB_SHAPED, "\u001b[0m")}-${index}`, at, "run.completed");
      case 5: return event(`e-${index}`, at, `custom.${ENVIRONMENT_VALUE}`);
      case 6: return event(`e-${index}`, at, `${"k".repeat(60)}.${PROVIDER_SHAPED}`);
      default: return event(`e-${index}`, at, "tool.started", { name: `tool_${index}` });
    }
  });
}

/** One field as the text view shows it on its own: normalised, credential shapes masked, registered values masked, cut. */
const field = (value: string, max: number) => displayText(redactSecretsInText(normalisedForDisplay(value)), { max });

async function get(events: readonly unknown[]): Promise<{ code: number; text: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-trace-mask-once-"));
  try {
    const file = path.join(dir, "foreign-trace.json");
    await writeFile(file, JSON.stringify({ events }));
    let text = "";
    const code = await traceCommand(["get", "foreign", "--trace-file", file], { stdout: { write: (chunk) => { text += chunk; } } });
    return { code, text };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("trace get text view on a 500-event trace", () => {
  it("trace get masks each field of 500 events as that field's own mask and cut does, an environment credential included", async () => {
    process.env[ENVIRONMENT_NAME] = ENVIRONMENT_VALUE;
    const events = manyEvents();
    const shown = await get(events);
    expect(shown.code).toBe(0);
    const expected = events.map((item) => {
      const name = item.kind.startsWith("tool.") && typeof item.data.name === "string" ? item.data.name : undefined;
      const outcome = item.kind === "tool.finished" && typeof item.data.ok === "boolean" ? (item.data.ok ? " ok" : " failed") : "";
      return `${field(item.id, 80)}  ${field(item.timestamp, 40)}  ${field(item.kind, 80)}${name === undefined ? "" : `  ${field(name, 80)}${outcome}`}\n`;
    }).join("");
    expect(shown.text).toBe(expected);
    const rendered = shown.text.replace(/\u001b\[[0-9;]*[A-Za-z]/g, "").replace(/[\u200b\u00ad]/g, "");
    for (const value of [GITHUB_SHAPED, PROVIDER_SHAPED, ENVIRONMENT_VALUE]) expect(rendered).not.toContain(value);
    expect(shown.text).toContain(`custom.${REDACTED_PLACEHOLDER}`);
  }, 60_000);
});
