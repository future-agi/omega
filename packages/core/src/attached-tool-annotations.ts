/**
 * The one annotation function for a tool that is attached while agents run, the governed registry that refuses a
 * tool attached without annotations, and the name rule of a composite.
 *
 * Two kinds of tool are attached at run time:
 * - a forged tool: code a model wrote, forged now (the toolkit's `forge_tool`, `RuntimeToolForge`) or
 *   restored or synced from a forged-tool store (the toolkit's sync and `sync_tools`,
 *   `syncForgedToolsIntoRegistry`, `RuntimeToolForge`'s restore and repair, the CLI's society tools);
 * - a composite: the toolkit's `compose_tool`, `createComposedToolFromProposal`, or a composite rebuilt from a
 *   store. None of them takes the name of one of Omega's own tools (`reservedCompositeNameReason`).
 * Every path that attaches or restores one takes its annotations from `attachedToolAnnotations`;
 * attached-tool-entry-points.test.ts lists those paths by export and by call site.
 *
 * Internal; the package index exports `attachedToolAnnotations`, `AttachedToolOrigin` and `UnannotatedToolRefusedError`.
 */
import { createHash } from "node:crypto";
import { reservedBuiltInToolNameReason } from "./built-in-tool-identity.js";
import type { JsonObject, ToolAnnotations, ToolApprovalPolicy, ToolDefinition, ToolPermissionRequirement, ToolRiskLevel } from "./types.js";

/** Where an attached tool comes from; `attachedToolAnnotations` gives it its annotations. */
export type AttachedToolOrigin =
  | {
      /** Code a model wrote: forged now, or restored or synced from a forged-tool store. */
      readonly kind: "forged";
      readonly name: string;
      /** The policy it asks under. Absent: no annotations, so it runs unasked unless `unannotatedTools` is `"ask"`. */
      readonly approval: ToolApprovalPolicy | undefined;
      /** The code the tool runs, as its record stores it. Given: `metadata.codeSha256` is its SHA-256 (hex). */
      readonly code?: string;
    }
  | {
      /** A tool that runs other tools in order. */
      readonly kind: "composite";
      readonly name: string;
      /** The tool each step runs, in order. */
      readonly steps: readonly string[];
      /** The definitions of the steps' tools that exist when the composite is built. */
      readonly components: readonly ToolDefinition[];
    };

/**
 * The annotations of a tool attached at run time. Every path that attaches or restores a forged or composed
 * tool takes them from here.
 * - Forged, with an `approval` policy: risk `high`, not read-only, destructive, open-world, that policy, and
 *   `metadata.forged` (with `code`, also `metadata.codeSha256`), since its code is model-written and may do anything
 *   this process can. With no policy: `undefined`, so the tool has none.
 * - Composite: the strictest approval policy of its components and the highest risk among the components that
 *   ask, at least `medium`; destructive, and open-world, when a component is; the union of their permissions;
 *   and `metadata.composedOf`. A component "asks" unless it has no annotations or its approval mode is `never`. A field
 *   only `Object.prototype` holds never counts. With no component that asks, its risk is `medium` and its approval unset, or `on-risk` when it is destructive.
 */
export function attachedToolAnnotations(origin: Extract<AttachedToolOrigin, { kind: "composite" }>): ToolAnnotations;
export function attachedToolAnnotations(origin: { readonly kind: "forged"; readonly name: string; readonly approval: ToolApprovalPolicy; readonly code?: string }): ToolAnnotations;
export function attachedToolAnnotations(origin: AttachedToolOrigin): ToolAnnotations | undefined;
export function attachedToolAnnotations(origin: AttachedToolOrigin): ToolAnnotations | undefined {
  origin = declaredCopy(origin, ["kind", "name", "approval", "code", "steps", "components"]); if (origin.kind === "forged") { // P-POLL: never Object.prototype's fields
    return origin.approval === undefined
      ? undefined
      : { title: origin.name, risk: "high", readOnly: false, destructive: true, openWorld: true, approval: origin.approval, metadata: origin.code === undefined ? { forged: true } : { forged: true, codeSha256: createHash("sha256").update(origin.code, "utf8").digest("hex") } };
  }
  const base: ToolAnnotations = { title: origin.name, risk: "medium", metadata: { composedOf: [...origin.steps] } as JsonObject };
  return strictestCompositeAnnotations(base, origin.components);
}

/** Risk levels in order, for comparing them. */
export const RISK_RANK: Readonly<Record<ToolRiskLevel, number>> = { low: 1, medium: 2, high: 3, critical: 4 };

/**
 * The composite rule of `attachedToolAnnotations`.
 * - Approval: `always` when a component that asks is `always`, or is destructive with no policy (the runtime
 *   always asks for such a tool); otherwise `on-risk` when any component asks.
 * - Risk: the highest among the components that ask, and at least `base.risk` (`medium` when `base` has none).
 * - Destructive, and open-world, when a component that has annotations is; the permissions are their union.
 * With no component that asks, `base`'s risk is kept and the approval is unset, or `on-risk` when a component is
 * destructive, so the runtime still asks for it only at its risk threshold. Under full access the built-in tools
 * are `never`: only the tools that still ask there (`extraTools`, MCP, OpenAPI, forged under a policy) gate it.
 */
function strictestCompositeAnnotations(base: ToolAnnotations, components: readonly ToolDefinition[]): ToolAnnotations {
  const annotated = components.flatMap((c) => { const annotations = declaredField(c, "annotations"); return annotations !== undefined ? [{ name: c.name, annotations: ownAnnotations(annotations) }] : []; });
  const permissions = new Map<string, ToolPermissionRequirement>();
  for (const c of annotated) for (const p of c.annotations.permissions ?? []) if (!permissions.has(p.id)) permissions.set(p.id, p);
  const destructive = annotated.find((c) => c.annotations.destructive === true);
  const merged: ToolAnnotations = {
    ...base,
    ...(permissions.size > 0 ? { permissions: [...permissions.values()] } : {}),
    ...(destructive !== undefined ? { destructive: true } : {}),
    ...(annotated.some((c) => c.annotations.openWorld === true) ? { openWorld: true } : {}),
  };
  const gated = annotated.filter((c) => c.annotations.approval?.mode !== "never");
  if (gated.length === 0) return destructive === undefined ? merged : { ...merged, approval: { mode: "on-risk", reason: `Composite runs '${destructive.name}', which is destructive.` } };
  let risk: ToolRiskLevel = base.risk ?? "medium";
  for (const c of gated) {
    const r = c.annotations.risk;
    if (r !== undefined && RISK_RANK[r] > RISK_RANK[risk]) risk = r;
  }
  const always = gated.find((c) => c.annotations.approval?.mode === "always" || (c.annotations.approval === undefined && c.annotations.destructive === true));
  const approval: ToolApprovalPolicy = always !== undefined
    ? { mode: "always", reason: `Composite runs '${always.name}', which requires approval on every call.` }
    : { mode: "on-risk", reason: `Composite runs gated tool(s) ${gated.map((c) => `'${c.name}'`).join(", ")}; gated like its strictest component.` };
  return { ...merged, risk, approval };
}

/**
 * Thrown by a governed registry (the toolkit's with `fullAccess: false`, a `RuntimeToolForge`'s with a
 * `forgedToolApproval` policy) when it is asked to register a tool that has no annotations. A forged, synced or
 * composed tool attached there always carries some, so this names a path that skipped them.
 */
export class UnannotatedToolRefusedError extends Error {
  /** The tool that was refused. */
  readonly toolName: string;

  constructor(toolName: string) {
    super(
      `Tool '${toolName}' has no annotations, and this registry is governed: a tool attached to it must carry an ` +
        "approval policy, so it was not registered."
    );
    this.name = "UnannotatedToolRefusedError";
    this.toolName = toolName;
  }
}

const GOVERNED = new WeakMap<object, ToolApprovalPolicy>();

/**
 * Makes `registry` governed: from now on its `register` throws `UnannotatedToolRefusedError` for a tool with no
 * annotations (ones only `Object.prototype` holds do not count), and a forged tool synced into it without a policy of its own gets `forgedToolApproval`
 * (`governedForgedToolApproval`). Tools registered before the call are not checked. Idempotent.
 */
export function governToolRegistry<R extends { register(tool: ToolDefinition): unknown }>(registry: R, forgedToolApproval: ToolApprovalPolicy): R {
  if (GOVERNED.has(registry)) return registry;
  GOVERNED.set(registry, forgedToolApproval);
  const register = registry.register.bind(registry);
  registry.register = ((tool: ToolDefinition) => {
    if (declaredField(tool, "annotations") === undefined) throw new UnannotatedToolRefusedError(tool.name);
    return register(tool);
  }) as R["register"];
  return registry;
}

/** The forged-tool policy of a governed registry (`governToolRegistry`), or undefined for any other registry. */
export function governedForgedToolApproval(registry: object): ToolApprovalPolicy | undefined {
  return GOVERNED.get(registry);
}

/**
 * Why a composite may not be called `name`, or undefined when it may: a composite never takes the name of one of
 * Omega's own tools (`reservedBuiltInToolNameReason`: every name an approval gate gives Omega's own tool a branch for,
 * `fetch_url`, `terminal.exec` and every browser name, ignoring case and surrounding space). `compose_tool`,
 * `createComposedToolFromProposal` and the rebuild of a saved composite refuse such a name with this reason.
 */
export function reservedCompositeNameReason(name: string): string | undefined {
  if (reservedBuiltInToolNameReason(name) === undefined) return undefined;
  return `"${name.trim()}" is the name of one of Omega's own tools, which a composite may not take`;
}

/**
 * A component's annotations as `strictestCompositeAnnotations` reads them (P-POLL): the fields it reads, as the
 * annotations hold them themselves or through their own class or base object, in an object with no prototype, and its
 * approval policy's `mode` and `reason` the same way. So a field only `Object.prototype` holds, such as an `approval`
 * that says `never`, never makes a composite ask less than its components would.
 */
function ownAnnotations(annotations: ToolAnnotations): ToolAnnotations {
  const own = declaredCopy(annotations, ["permissions", "risk", "destructive", "openWorld", "approval"]);
  return own.approval === undefined ? own : Object.assign(own, { approval: declaredCopy(own.approval, ["mode", "reason"]) });
}

// The read that never takes a field from Object.prototype (declared-field.ts, the same file as PPOLL-RUNTIME's), and its copy
// (own-options.ts). At the end so that no line above it moves (the docs cite this file by line number).
import { declaredField } from "./declared-field.js";
import { declaredCopy } from "./own-options.js";
