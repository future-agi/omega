/**
 * FORGE-STUB-c-d: a call's tool source never comes from Object.prototype.
 *
 * Port round 4b read the provenance and its kind as own fields in the CLI's approval-tool-source.ts and pinned it with
 * six cases (packages/cli/src/chat/approval-tool-source-pollution.test.ts at 658bbfe2e6). FORGE-STUB-c moved
 * approvalToolSource into core (tool-source.ts), which read `request.annotations?.provenance?.kind` plainly, and the CLI
 * now re-exports core's. Those six cases run here against core, under the same three pollutions (a data property, an
 * enumerable one as a JSON `__proto__` merge makes, and an accessor), each after its control on a clean prototype: a tool
 * with no provenance of its own stays `no-provenance`, so its own read-only claim never counts, and a provenance of its
 * own with no kind of its own is no source Omega knows. The annotations read gets the same cases: a call, or a tool in a
 * read-only tool set, with no annotations of its own has no source. Lead ruling 415 adds `readOnly`: a tool whose own
 * source counts its hints but that declares no `readOnly` of its own is in no read-only tool set while Object.prototype
 * holds `readOnly: true`. Each of these is red at 9a37d9895 and green here.
 * The controls (an own provenance of each kind, a trusted server's MCP import, the built-in identity, a provenance an
 * `Object.create` base holds, and an own `readOnly: true` or one such a base holds) resolve exactly as at 9a37d9895,
 * clean or polluted.
 */
import { afterEach, describe, expect, it } from "vitest";
import { withBuiltInToolIdentity } from "../built-in-tool-identity.js";
import { approvalToolSource, countsAsReadOnlyTool, toolHintsCount, toolScopeHintsCount } from "../tool-source.js";
import type { ToolAnnotations } from "../types.js";

type Pollution = Readonly<Record<string, unknown>>;

/** The descriptor each mode puts on Object.prototype (port round 4b's pollution-harness.mjs modes, by the same names). */
const MODES: readonly { readonly name: string; readonly descriptor: (value: unknown) => PropertyDescriptor }[] = [
  { name: "value", descriptor: (value) => ({ configurable: true, enumerable: false, writable: true, value }) },
  { name: "JSON merge", descriptor: (value) => ({ configurable: true, enumerable: true, writable: true, value }) },
  { name: "accessor", descriptor: (value) => ({ configurable: true, enumerable: false, get: () => value, set: () => undefined }) }
];
const CONTROL = "control, clean prototype";
const FIELDS = ["annotations", "provenance", "kind", "readOnly"] as const;

/** Runs `run` with each field of `fields` on Object.prototype, as `mode` puts it there, and takes them out in `finally`. */
function withPollution<T>(mode: (typeof MODES)[number], fields: Pollution, run: () => T): T {
  const previous = new Map(Object.keys(fields).map((field) => [field, Object.getOwnPropertyDescriptor(Object.prototype, field)]));
  try {
    for (const [field, value] of Object.entries(fields)) Object.defineProperty(Object.prototype, field, mode.descriptor(value));
    return run();
  } finally {
    for (const [field, descriptor] of previous) {
      if (descriptor === undefined) delete (Object.prototype as Record<string, unknown>)[field];
      else Object.defineProperty(Object.prototype, field, descriptor);
    }
  }
}

afterEach(() => {
  for (const field of FIELDS) expect(Object.hasOwn(Object.prototype, field), `Object.prototype.${field} was taken out`).toBe(false);
});

const INHERITED_PROVENANCE = { kind: "local", source: "inherited" };
const INHERITED_ANNOTATIONS = { readOnly: true, risk: "low", provenance: INHERITED_PROVENANCE };

describe("a call's tool source never comes from Object.prototype (port round 4b's cases, against core)", () => {
  for (const mode of MODES) {
    it(`${mode.name} a tool with no provenance of its own stays no-provenance, its read-only claim uncounted`, () => {
      const request = { toolName: "lookup", annotations: { readOnly: true, risk: "low" as const } };
      const run = (): unknown => [approvalToolSource(request), toolHintsCount(request)];
      expect(run(), CONTROL).toEqual(["no-provenance", false]);
      expect(withPollution(mode, { provenance: INHERITED_PROVENANCE }, run)).toEqual(run());
    });

    it(`${mode.name} a provenance of its own with no kind of its own is no source Omega knows`, () => {
      const request = { toolName: "lookup", annotations: { readOnly: true, risk: "low" as const, provenance: { source: "srv" } as never } };
      const run = (): unknown => approvalToolSource(request);
      expect(run(), CONTROL).toBe("no-provenance");
      expect(withPollution(mode, { kind: "openapi" }, run)).toBe("no-provenance");
    });
  }
});

describe("a call or a tool with no annotations of its own has no source, whatever annotations Object.prototype holds", () => {
  for (const mode of MODES) {
    it(`${mode.name} a call with no annotations of its own stays no-provenance, its hints uncounted`, () => {
      const request = { toolName: "lookup" };
      const run = (): unknown => [approvalToolSource(request), toolHintsCount(request)];
      expect(run(), CONTROL).toEqual(["no-provenance", false]);
      expect(withPollution(mode, { annotations: INHERITED_ANNOTATIONS }, run)).toEqual(run());
    });

    it(`${mode.name} a tool with no annotations of its own is in no read-only tool set`, () => {
      const tool = { name: "lookup" };
      const run = (): unknown => [toolScopeHintsCount(tool), countsAsReadOnlyTool(tool)];
      expect(run(), CONTROL).toEqual([false, false]);
      expect(withPollution(mode, { annotations: INHERITED_ANNOTATIONS }, run)).toEqual(run());
    });

    it(`${mode.name} the built-in identity also requires the call's own annotations`, () => {
      const request = { toolName: "file_read" };
      const tool = { name: "file_read" };
      const run = (): unknown => [approvalToolSource(request), toolHintsCount(request), toolScopeHintsCount(tool), countsAsReadOnlyTool(tool)];
      expect(run(), CONTROL).toEqual(["no-provenance", false, false, false]);
      const annotations = withBuiltInToolIdentity("file_read", { readOnly: true });
      expect(withPollution(mode, { annotations }, run)).toEqual(run());
    });
  }

  it("never evaluates an annotations getter on Object.prototype in any source or read-only helper", () => {
    let reads = 0;
    const mode = { name: "accessor", descriptor: (): PropertyDescriptor => ({ configurable: true, get: () => (++reads, INHERITED_ANNOTATIONS) }) };
    const request = { toolName: "lookup" };
    const tool = { name: "lookup" };
    const run = (): unknown => [approvalToolSource(request), toolHintsCount(request), toolScopeHintsCount(tool), countsAsReadOnlyTool(tool)];
    expect(run(), CONTROL).toEqual(["no-provenance", false, false, false]);
    expect(withPollution(mode, { annotations: INHERITED_ANNOTATIONS }, run)).toEqual(run());
    expect(reads).toBe(0);
  });
});

describe("a tool's readOnly never comes from Object.prototype", () => {
  const scoped = (annotations: ToolAnnotations) => ({ name: "lookup", annotations });
  const answers = (tool: ReturnType<typeof scoped>): unknown => [
    toolHintsCount({ toolName: tool.name, annotations: tool.annotations }), toolScopeHintsCount(tool), countsAsReadOnlyTool(tool)
  ];
  const LOCAL = scoped({ provenance: { kind: "local", source: "my-app" } });
  const TRUSTED_MCP = scoped({ provenance: { kind: "mcp", source: "srv" }, metadata: { trustedServer: true } });
  for (const mode of MODES) {
    it(`${mode.name} a tool whose source counts its hints but with no readOnly of its own is in no read-only tool set`, () => {
      const run = (): unknown => [answers(LOCAL), answers(TRUSTED_MCP)];
      expect(run(), CONTROL).toEqual([[true, true, false], [false, true, false]]);
      expect(withPollution(mode, { readOnly: true }, run)).toEqual(run());
    });

    it(`${mode.name} a tool's own readOnly: true, or one its Object.create base holds, still counts`, () => {
      const own = scoped({ readOnly: true, provenance: { kind: "local", source: "my-app" } });
      const base = scoped(Object.create({ readOnly: true }, { provenance: { value: { kind: "local" }, enumerable: true } }) as ToolAnnotations);
      const run = (): unknown => [answers(own), answers(base)];
      expect(run(), CONTROL).toEqual([[true, true, true], [true, true, true]]);
      expect(withPollution(mode, { readOnly: true }, run)).toEqual(run());
    });
  }

  it("never evaluates a readOnly getter on Object.prototype in a read-only helper", () => {
    let reads = 0;
    const mode = { name: "accessor", descriptor: (): PropertyDescriptor => ({ configurable: true, get: () => (++reads, true) }) };
    const run = (): unknown => [answers(LOCAL), answers(TRUSTED_MCP)];
    expect(run(), CONTROL).toEqual([[true, true, false], [false, true, false]]);
    expect(withPollution(mode, { readOnly: true }, run)).toEqual(run());
    expect(reads).toBe(0);
  });
});

describe("controls: an own source resolves as at 9a37d9895, clean or polluted", () => {
  const sourced = (annotations: ToolAnnotations, toolName = "lookup") => ({ toolName, annotations });
  const answers = (request: { readonly toolName: string; readonly annotations: ToolAnnotations }): unknown => [
    approvalToolSource(request), toolHintsCount(request), toolScopeHintsCount({ name: request.toolName, annotations: request.annotations }),
    countsAsReadOnlyTool({ name: request.toolName, annotations: request.annotations })
  ];
  const ROWS: readonly { readonly name: string; readonly request: ReturnType<typeof sourced>; readonly expected: unknown }[] = [
    { name: "an own provenance { kind: 'local' }", request: sourced({ readOnly: true, provenance: { kind: "local" } }), expected: ["local", true, true, true] },
    { name: "an own OpenAPI provenance", request: sourced({ readOnly: true, provenance: { kind: "openapi", source: "api" } }), expected: ["openapi", true, true, true] },
    { name: "an untrusted server's MCP import", request: sourced({ readOnly: true, provenance: { kind: "mcp", source: "srv" } }), expected: ["mcp", false, false, false] },
    {
      name: "a trusted server's MCP import",
      request: sourced({ readOnly: true, provenance: { kind: "mcp", source: "srv" }, metadata: { trustedServer: true } }),
      expected: ["mcp", false, true, true]
    },
    { name: "an own frontend provenance", request: sourced({ readOnly: true, provenance: { kind: "frontend" } }), expected: ["frontend", false, false, false] },
    { name: "an own A2A provenance", request: sourced({ readOnly: true, provenance: { kind: "a2a" } }), expected: ["a2a", false, false, false] },
    { name: "an own remote provenance", request: sourced({ readOnly: true, provenance: { kind: "remote" } }), expected: ["remote", false, false, false] },
    { name: "Omega's own tool, by its built-in identity", request: sourced(withBuiltInToolIdentity("file_read", { readOnly: true }), "file_read"), expected: ["built-in", true, true, true] },
    {
      name: "a provenance an Object.create base holds",
      request: sourced(Object.create({ provenance: { kind: "local" } }, { readOnly: { value: true, enumerable: true } }) as ToolAnnotations),
      expected: ["local", true, true, true]
    }
  ];
  for (const row of ROWS) {
    it(`${row.name} resolves as before, and an own field wins over Object.prototype's in every mode`, () => {
      expect(answers(row.request), CONTROL).toEqual(row.expected);
      for (const mode of MODES) {
        const polluted = withPollution(mode, { annotations: { provenance: { kind: "remote" } }, provenance: { kind: "remote" }, kind: "remote" }, () => answers(row.request));
        expect(polluted, mode.name).toEqual(row.expected);
      }
    });
  }
});
