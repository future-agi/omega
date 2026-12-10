/**
 * `omega dev` listens on the port its own --port flag set. With `port` set on Object.prototype, and no --port, the
 * parsed arguments carried the inherited port (dev-command.ts `parseDevArgs`), which skipped the flag's own port check.
 * The case runs on a clean Object.prototype first (the control), then under the pollution, and expects the clean
 * outcome again.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { withPollutionSync, type PollutionOptions } from "../../../../scripts/lib/pollution-harness.mjs";
import { parseStudioDevArgs } from "./dev-command.js";

const CONTROL = "control, clean prototype";
const MODES: readonly { readonly name: string; readonly options: (fields: Record<string, unknown>) => PollutionOptions }[] = [
  { name: "value", options: (fields) => ({ mode: "value", fields: Object.keys(fields), values: fields }) },
  { name: "JSON merge", options: (fields) => ({ mode: "value", fields: Object.keys(fields), values: fields, enumerable: true }) }
];

describe("omega dev's port", () => {
  it("is the --port flag's own value, never a port only Object.prototype holds", () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "omega-dev-port-"));
    try {
      const hasPort = (args: readonly string[]): boolean => Object.hasOwn(parseStudioDevArgs(args, cwd, {}), "port");
      expect(hasPort([]), CONTROL).toBe(false);
      for (const mode of MODES) expect(withPollutionSync(mode.options({ port: 9 }), () => hasPort([])), mode.name).toBe(false);
      // The flag still sets it.
      expect(parseStudioDevArgs(["--port", "4321"], cwd, {}).port).toBe(4321);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
