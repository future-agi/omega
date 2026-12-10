/**
 * agent-toolkit.ts — the ONE full-capability agent toolkit, enabled by default.
 *
 * Assembles, into a single LIVE self-extending registry, every always-available capability an agent needs to
 * "do anything a human engineer can from a shell, and grow itself":
 *   • Full shell + file IO  — read, write, install, run anything (createBaselineBashTools, full-access).
 *   • terminal_exec + files — the governed core personal tools (createCorePersonalTools).
 *   • Create + attach tools — `forge_tool`: write code → executed smoke test (required: ForgeNoTestsError
 *                              without one) → ATTACH to self (callable this session) → PERSIST (survives runs).
 *   • Discover tools        — a DYNAMIC `tool_search` that reflects the current registry, including just-forged tools.
 *   • Any heavier modules    — injected via `extraTools` (Chromium browser w/ screenshots, Brave web search, MCP,
 *                              …). They attach to the SAME registry, so core never depends on Playwright or keys;
 *                              the app layer passes them in and they are enabled by default when available.
 *
 * "Full access" is the DEFAULT here: the risky tools (shell/edit/file-write/network) are not approval-gated,
 * because this is the trusted, unrestricted agent profile. Pass { fullAccess: false } to restore the governed
 * approval gates. In that governed profile `forge_tool`, `compose_tool` and `sync_tools` require approval on
 * EVERY call (forged code runs in-process, outside the sandbox, unless `forgeSandbox` is set), every tool
 * the toolkit forges, and every forged tool it attaches from the store, asks before each call
 * (`forgedToolApproval`), and the registry refuses a tool with no annotations (`UnannotatedToolRefusedError`).
 * In both profiles a composite (built by `compose_tool`, or attached from the store) asks wherever one of its
 * tools would: it carries the strictest approval policy of its tools and puts each step through the run's
 * checks (agent-toolkit-compose.ts), so it cannot launder a gated tool past the approver. Every forged or
 * composed tool takes its annotations from `attachedToolAnnotations` (attached-tool-annotations.ts).
 * With `forgeSandbox`, forged code (its smoke test and every later call) runs as a `node` script in that sandbox.
 * Nothing here is a stub — every tool executes against the active sandbox / live registry.
 */
import { defineTool } from "./tools.js";
import { createReversibleToolRegistry, type ReversibleToolRegistry } from "./tool-self-extension.js";
import { createCorePersonalTools, type CorePersonalToolOptions } from "./personal-tools.js";
import { ForgeNoTestsError } from "./forge-failure.js"; import { reservedBuiltInToolNameReason, withBuiltInToolIdentity } from "./built-in-tool-identity.js";
import { createBaselineBashTools, type BaselineBashToolOptions } from "./baseline-bash-tools.js";
import { searchTools, type SearchableTool } from "./tool-search.js";
import { forgeInProcess, forgeInSandbox, makeSyncTool, mirrorRegistrations, syncForgedTools, type ForgedToolAttachOptions, type ToolAttachTarget } from "./agent-toolkit-forge.js";
import { makeComposeTool } from "./agent-toolkit-compose.js";
import { governToolRegistry } from "./attached-tool-annotations.js";
import { UNTESTED_FORGE_STUB_CODE, isUntestedForgeStub, type ForgedToolStore } from "./forged-tool-persistence.js";

export { syncForgedToolsIntoRegistry } from "./agent-toolkit-forge.js";
export { attachedToolAnnotations, UnannotatedToolRefusedError, type AttachedToolOrigin } from "./attached-tool-annotations.js";
import type { JsonObject, JsonValue, Sandbox, ToolAnnotations, ToolApprovalPolicy, ToolDefinition } from "./types.js";

export interface FullAccessToolkitOptions extends CorePersonalToolOptions, BaselineBashToolOptions {
  /** Persist forged tools here so they survive across runs, attempts and sibling agents. */
  readonly forgedToolStore?: ForgedToolStore;
  /** Heavier capability modules to attach (browser, web search, MCP, …). Injected so core stays dependency-free. */
  readonly extraTools?: readonly ToolDefinition[];
  /**
   * Unrestricted shell/file/network (no approval gates). DEFAULT true — this is the full-capability profile.
   * `false` restores the approval gates, and also makes `forge_tool`, `compose_tool` and `sync_tools` require
   * approval on every call, and every tool the toolkit forges, and every forged tool it attaches from
   * `forgedToolStore`, ask before each call (`forgedToolApproval`); a composite from the store asks wherever
   * one of its tools would. The toolkit's `registry` then refuses a tool with no annotations: its `register`
   * throws `UnannotatedToolRefusedError`.
   */
  readonly fullAccess?: boolean;
  /**
   * The approval policy of each tool `forge_tool` attaches and each forged tool attached from
   * `forgedToolStore` (not of a composite from the store, which asks wherever one of its tools would).
   * Applies only with `fullAccess: false`, where it defaults to `always`: forged code is model-written, so
   * every call asks, and a stored tool's code is compiled only at its first approved call. Pass
   * `{ mode: "never", reason }` to let forged tools run unasked. With full access, forged tools carry no
   * annotations, so they run unasked unless the runtime's `unannotatedTools` is `"ask"`.
   */
  readonly forgedToolApproval?: ToolApprovalPolicy;
  /** Register the self-attaching `forge_tool`. DEFAULT true. */
  readonly enableForge?: boolean;
  /** Register the `compose_tool` (merge tools into an executable composite). DEFAULT true. */
  readonly enableCompose?: boolean;
  /** Register the dynamic `tool_search`. DEFAULT true. */
  readonly enableToolSearch?: boolean;
  /**
   * Run forged code in this sandbox instead of in-process: `forge_tool`'s smoke test and every call of a
   * tool the toolkit forges, or of a forged tool it attaches from `forgedToolStore`, run as a `node` script
   * there (see `executeForgedToolInSandbox`), including stored tools that were forged in-process; a stored
   * tool whose code defines no function is not attached. Build it env-scrubbed (`inheritEnv: false`). When
   * absent, forged code runs in-process, as before.
   */
  readonly forgeSandbox?: Sandbox;
  /**
   * A registry to also add every tool the toolkit attaches later (forged, composed or synced), such as
   * the `ToolRegistry` you pass to `createOmega({ tools })`, so the app can call them. Register
   * `toolkit.tools` into it yourself first; those are not added again. A tool later unregistered from
   * `toolkit.registry` (a rolled-back forge) is removed from it only when it has an `unregister` method;
   * a `ToolRegistry` has none, so the tool stays callable there.
   */
  readonly attachTo?: ToolAttachTarget;
}

export interface FullAccessToolkit {
  /**
   * The toolkit's own registry, where `forge_tool` and `compose_tool` attach new tools. An app built with
   * `createOmega` or `runAgent` runs against its own registry, not this one. With `fullAccess: false` its
   * `register` throws `UnannotatedToolRefusedError` for a tool with no annotations.
   */
  readonly registry: ReversibleToolRegistry;
  /**
   * The tools in the registry, read live: tools forged or composed later are included. An app built with
   * `createOmega` copies the list when it is built, so pass `attachTo` for it to see later tools.
   */
  readonly tools: ToolDefinition[];
}

function neverApproval(reason: string): ToolApprovalPolicy {
  return { mode: "never", reason };
}

/** Governed profile (fullAccess:false): forge/compose/sync run or attach code, so every call needs approval. */
function governedToolAnnotations(title: string, reason: string): ToolAnnotations {
  return { title, risk: "high", destructive: true, approval: { mode: "always", reason } };
}

/**
 * The `forge_tool`: create a tool, verify it by EXECUTING its required `smokeTest`, attach it to the live
 * registry, and persist it. A call whose `smokeTest` lacks an input or an expected fails (ForgeNoTestsError).
 */
function makeForgeTool(
  registry: ReversibleToolRegistry,
  store: ForgedToolStore | undefined,
  governed: boolean,
  sandbox: Sandbox | undefined,
  attach: ForgedToolAttachOptions
): ToolDefinition {
  return defineTool({
    name: "forge_tool",
    description:
      "Create a NEW tool and ATTACH it to yourself so you can call it immediately (it is also persisted so it " +
      "survives across runs). Provide a unique `name`, a `description`, and a `code` body that defines ONE " +
      "function (named `function f(input){...}` or `const f = (input) => ...`), and a smokeTest {input, expected} " +
      "(required): it is EXECUTED first and the tool is rejected unless it passes. Use this when you keep " +
      "hand-rolling the same logic — crystallize it once, reuse it forever.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        description: { type: "string" },
        code: { type: "string", description: "JS defining one function (input)=>output." },
        inputSchema: { type: "object", description: "Optional JSON-schema `properties` for the tool input." },
        smokeTest: { type: "object", description: "Required {input, expected}: executed before the tool is accepted, which needs the call to return expected." },
      },
      required: ["name", "code", "smokeTest"],
      additionalProperties: false,
    },
    annotations: governed
      ? governedToolAnnotations(
          "Forge tool",
          sandbox !== undefined
            ? "Forging runs model-written code in the forge sandbox; the governed toolkit (fullAccess:false) requires approval."
            : "Forging runs model-written code in-process, outside the sandbox; the governed toolkit (fullAccess:false) requires approval."
        )
      : {
          title: "Forge tool",
          risk: "high",
          approval: {
            mode: "never",
            reason: sandbox !== undefined
              ? "Forging runs model-written code in the forge sandbox; its required smoke test runs before it is attached."
              : "Forging runs model-written code in-process; its required smoke test runs before it is attached."
          },
        },
    async execute(input): Promise<JsonValue> {
      const name = typeof declaredField(input, "name") === "string" ? declaredField(input, "name") as string : ""; // the call's input, never Object.prototype's
      if (reservedBuiltInToolNameReason(name) !== undefined || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return { ok: false, error: reservedBuiltInToolNameReason(name) ?? "name must be a valid identifier" };
      if (registry.get(name) !== undefined) return { ok: false, error: `a tool named '${name}' already exists` };
      // No smoke test with an input and an expected fails the forge (ForgeNoTestsError); a registry that checks input refuses a call with none first.
      const smoke = declaredField(input, "smokeTest"); // the call's own smoke test, its input and expected too: an inherited one tests nothing
      if (smoke === null || typeof smoke !== "object" || Array.isArray(smoke) || !declaresField(smoke, "input") || !declaresField(smoke, "expected")) return { ok: false, errorName: "ForgeNoTestsError", error: new ForgeNoTestsError(name, "smoke-test").message };
      const code = typeof declaredField(input, "code") === "string" ? declaredField(input, "code") as string : ""; // never Object.prototype.code
      const inputSchema = declaredField(input, "inputSchema"); if (isUntestedForgeStub({ code, inputSchemaProperties: inputSchema !== null && typeof inputSchema === "object" && !Array.isArray(inputSchema) ? (inputSchema as JsonObject) : {} })) return { ok: false, error: `'${name}': the code is the untested stub an earlier version saved (${UNTESTED_FORGE_STUB_CODE}), which is never attached, whatever its smoke test; write the tool's own code` };
      return sandbox !== undefined
        ? forgeInSandbox(registry, store, sandbox, name, code, input, attach)
        : forgeInProcess(registry, store, name, code, input, attach);
    },
  });
}

/** A `tool_search` that reflects the CURRENT registry (so newly forged tools are discoverable immediately). */
function makeDynamicToolSearch(registry: ReversibleToolRegistry): ToolDefinition {
  return defineTool({
    name: "tool_search",
    description:
      "Search your CURRENTLY available tools by capability (including ones you just forged). Returns the most " +
      "relevant tool names ranked by relevance. Use it before guessing a tool name or hand-rolling logic.",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string" }, limit: { type: "number" } },
      required: ["query"],
      additionalProperties: false,
    },
    annotations: withBuiltInToolIdentity("tool_search", { title: "Tool search", readOnly: true, risk: "low", approval: { mode: "never", reason: "Read-only listing of available tools." } }),
    execute(input): JsonValue {
      const query = typeof declaredField(input, "query") === "string" ? declaredField(input, "query") as string : ""; // the call's input, never Object.prototype's
      const limit = typeof declaredField(input, "limit") === "number" ? declaredField(input, "limit") as number : undefined;
      const searchable: SearchableTool[] = registry.list().map((t) => ({
        name: t.name,
        ...(typeof t.description === "string" ? { description: t.description } : {}),
      }));
      const results = searchTools(searchable, query, limit !== undefined ? { limit } : {});
      return { ok: true, query, count: results.length, results: results.map((r) => ({ name: r.name, score: r.score })) };
    },
  });
}

/**
 * Build the one full-capability toolkit. Returns a live {@link ReversibleToolRegistry} (forged tools attach to it)
 * and a snapshot of its tools. Full access + forge + compose + tool-search are ON by default — this IS the default
 * agent. Pass a SHARED `forgedToolStore` to give the whole society one tool library (sharing + sync are then ON).
 *
 * @remarks Security: with `fullAccess` left on (the default), the shell, file write, file delete, edit
 * and network tools never ask for approval, and `forge_tool` and `compose_tool` let the agent add tools
 * while it runs. A composite still asks wherever one of its components would. Use it only in a sandbox
 * where anything the agent can reach may be changed; pass `fullAccess: false` to keep each tool's own
 * approval policy. Only the own properties of `options` count (one it only inherits is ignored); an `options` whose prototype is neither `Object.prototype` nor `null` throws a `TypeError`.
 */
export function createFullAccessAgentToolkit(options: FullAccessToolkitOptions = {}): FullAccessToolkit {
  options = ownOptions(options, "createFullAccessAgentToolkit options"); const fullAccess = options.fullAccess !== false; // default ON; P-POLL: own options only, failing closed
  const accessOverrides: Partial<FullAccessToolkitOptions> = fullAccess
    ? {
        terminalApproval: neverApproval("full-access agent: unrestricted shell"),
        fileWriteApproval: neverApproval("full-access agent: unrestricted file writes"),
        fileDeleteApproval: neverApproval("full-access agent: unrestricted file deletes"),
        shellApproval: neverApproval("full-access agent: unrestricted shell"),
        editApproval: neverApproval("full-access agent: unrestricted edits"),
        networkApproval: neverApproval("full-access agent: unrestricted network"),
      }
    : {};
  const merged = { ...options, ...accessOverrides };

  const personal = createCorePersonalTools(merged);
  const bash = createBaselineBashTools(merged);
  const bashNames = new Set(bash.map((t) => t.name));
  const seed: ToolDefinition[] = [
    ...personal.filter((t) => !bashNames.has(t.name)),
    ...bash,
    ...(options.extraTools ?? []),
  ];

  const registry = createReversibleToolRegistry(seed);
  const attach: ForgedToolAttachOptions = fullAccess
    ? {}
    : {
        approval: options.forgedToolApproval ?? {
          mode: "always",
          reason: options.forgeSandbox !== undefined
            ? "Forged code runs in the forge sandbox; the governed toolkit (fullAccess:false) asks before each call."
            : "Forged code runs in this process, outside the sandbox; the governed toolkit (fullAccess:false) asks before each call."
        }
      };
  // Governed: from here on nothing is attached without annotations, and a sync with no policy of its own uses this one.
  if (Object.hasOwn(attach, "approval") && attach.approval !== undefined) governToolRegistry(registry, attach.approval);

  // Pull in any tools the society already shares (so a fresh member starts with the team's forged toolkit).
  if (options.forgedToolStore !== undefined) {
    syncForgedTools(registry, options.forgedToolStore, options.forgeSandbox, attach);
  }
  if (options.enableForge !== false && registry.get("forge_tool") === undefined) {
    registry.register(makeForgeTool(registry, options.forgedToolStore, !fullAccess, options.forgeSandbox, attach));
  }
  if (options.enableCompose !== false && registry.get("compose_tool") === undefined) {
    const composeAnnotations: ToolAnnotations = fullAccess
      ? { title: "Compose tool", risk: "medium", approval: { mode: "never", reason: "Composing runs nothing; a composite asks wherever one of its components would." } }
      : governedToolAnnotations("Compose tool", "Composing attaches a new callable tool; the governed toolkit (fullAccess:false) requires approval.");
    registry.register(makeComposeTool(registry, options.forgedToolStore, composeAnnotations));
  }
  if (options.forgedToolStore !== undefined && registry.get("sync_tools") === undefined) {
    const syncAnnotations: ToolAnnotations = fullAccess
      ? { title: "Sync society tools", risk: "high", approval: { mode: "never", reason: "full-access agent: attaches teammates' forged tools unasked." } }
      : governedToolAnnotations("Sync society tools", "Syncing attaches teammates' forged code; the governed toolkit (fullAccess:false) requires approval.");
    registry.register(makeSyncTool(registry, options.forgedToolStore, options.forgeSandbox, syncAnnotations, attach));
  }
  if (options.enableToolSearch !== false && registry.get("tool_search") === undefined) {
    registry.register(makeDynamicToolSearch(registry));
  }

  if (options.attachTo !== undefined) {
    mirrorRegistrations(registry, options.attachTo);
  }

  return {
    registry,
    get tools() {
      return registry.list();
    },
  };
}

// The own-options copy (P-POLL). At the end so that no line above it moves (the docs cite this file by line number).
import { ownOptions } from "./own-options.js";

// The read that never takes a field from Object.prototype (PPOLL-RUNTIME). At the end so that no line above it moves (the docs cite this file by line number).
import { declaredField, declaresField } from "./declared-field.js";
