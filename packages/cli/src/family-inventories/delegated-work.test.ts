import { describe, expect, it } from "vitest";
import { createOmegaDelegatedWorkerAdapterManifest } from "@omega/core";
import { DELEGATED_WORK_COMMANDS } from "./delegated-work.js";

describe("delegated-work family inventory examples", () => {
  it("every `--capability` example is a value an adapter manifest accepts", () => {
    const examples = DELEGATED_WORK_COMMANDS.lines.flatMap((line) =>
      [...line.usage.matchAll(/--capability ([^\]\s|]+)/g)].map((match) => match[1]!)
    );
    expect(examples.length).toBeGreaterThan(0);
    for (const capability of examples) {
      // The manifest path (`adapter-save`, core normalizeCapabilities) takes the canonical spelling only;
      // a help example that teaches another spelling sends users to a rejected manifest.
      expect(() => createOmegaDelegatedWorkerAdapterManifest({
        adapterId: "worker-adapter:help-example",
        createdAt: "2026-09-23T00:00:00.000Z",
        name: "Help example",
        runtimeKind: "code_worker",
        command: process.execPath,
        args: [],
        taskDelivery: "stdin",
        roles: ["implementer"],
        capabilityRefs: [capability] as never
      }), `--capability ${capability}`).not.toThrow();
    }
  });
});
