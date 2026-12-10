/**
 * LOCAL-AGENT IMPORT — the apply step. Turns a pure {@link ImportPlan} (built by `import-plan.ts`) into
 * real workspace changes by driving INJECTED sinks. The sinks are the EXISTING governed writers (Connect
 * credential reuse, the probe-first MCP consent writer, the reversible `.omega/instructions.md` block
 * writer, and the chat model-pick writer) — the integrator supplies them from the live controller so this
 * module never imports the controller and stays unit-testable with mock sinks.
 *
 * INVARIANTS mirrored from the plan/world-import contract:
 *  - MCP servers are added `trusted:false` and never auto-spawned (the sink enforces it).
 *  - Every action is best-effort and isolated: one failure is recorded and the rest still apply.
 *  - Nothing here reads or writes a foreign tool's files — the plan already carries the normalized data.
 */
import type { ImportPlan, ImportedInstruction, ImportedMcpServer } from "./types.js";

/** The governed writers the integrator wires from the live controller. Each resolves a short note. */
export interface ImportApplySinks {
  /** Probe-first add of a normalized MCP server (forced `trusted:false`); `added:false` if it already exists. */
  addMcpServer(server: ImportedMcpServer): Promise<{ readonly added: boolean; readonly note: string }>;
  /** Append a reversible, marker-delimited instruction block to `.omega/instructions.md`. */
  appendInstruction(instruction: ImportedInstruction, agentId: string): Promise<{ readonly ref: string }>;
  /** Import a foreign login via the existing Connect reuse path (read-only toward the foreign store). */
  reuseCredential(vendor: string): Promise<{ readonly ok: boolean; readonly note: string }>;
  /** Adopt a detected model preference (persisted as the project's chat model choice). */
  setModelPref(model: string, provider: string | undefined): Promise<{ readonly ok: boolean; readonly note: string }>;
}

/** What actually landed, plus per-action notes and any failures (honest, never thrown). */
export interface ImportApplyResult {
  readonly applied: {
    readonly credentials: number;
    readonly mcpServers: number;
    readonly instructions: number;
    readonly modelPref: number;
  };
  /** Human-readable lines describing each successful action (safe — names only). */
  readonly notes: readonly string[];
  /** Human-readable lines for actions that failed (the run continues past each). */
  readonly failures: readonly string[];
}

/**
 * Execute every action in `plan` against `sinks`, in a stable order (credentials → MCP → instructions →
 * model pref) so the receipt reads naturally. Each action is wrapped so a single failure never aborts the
 * run. Returns a tally + notes; the caller renders the receipt and (separately) records the reversible
 * journal the sinks already write.
 */
export async function applyImportPlan(plan: ImportPlan, sinks: ImportApplySinks): Promise<ImportApplyResult> {
  const applied = { credentials: 0, mcpServers: 0, instructions: 0, modelPref: 0 };
  const notes: string[] = [];
  const failures: string[] = [];

  const ordered = [...plan.actions].sort((a, b) => actionRank(a.kind) - actionRank(b.kind));
  for (const action of ordered) {
    try {
      switch (action.kind) {
        case "credentials": {
          const r = await sinks.reuseCredential(action.vendor);
          if (r.ok) {
            applied.credentials += 1;
            notes.push(`✓ login: reused ${action.vendor} (${r.note})`);
          } else {
            failures.push(`login ${action.vendor}: ${r.note}`);
          }
          break;
        }
        case "mcpServer": {
          const r = await sinks.addMcpServer(action.server);
          applied.mcpServers += r.added ? 1 : 0;
          notes.push(`${r.added ? "✓" : "·"} mcp: ${action.server.name} — ${r.note}`);
          break;
        }
        case "instruction": {
          const r = await sinks.appendInstruction(action.instruction, action.agentId);
          applied.instructions += 1;
          notes.push(`✓ instructions: ${action.instruction.name} (${action.instruction.chars} chars) → .omega/instructions.md [${r.ref}]`);
          break;
        }
        case "modelPref": {
          const r = await sinks.setModelPref(action.model, action.provider);
          if (r.ok) {
            applied.modelPref += 1;
            notes.push(`✓ model: ${action.provider !== undefined ? `${action.provider}/` : ""}${action.model} (${r.note})`);
          } else {
            failures.push(`model ${action.model}: ${r.note}`);
          }
          break;
        }
      }
    } catch (err) {
      failures.push(`${action.kind}: ${maskCaughtErrorText(err, err instanceof Error ? err.message : String(err))}`);
    }
  }

  return { applied, notes, failures };
}

/** Stable apply order: credentials first (so a model pick can bind), then MCP, instructions, model pref. */
function actionRank(kind: ImportPlan["actions"][number]["kind"]): number {
  switch (kind) {
    case "credentials": return 0;
    case "mcpServer": return 1;
    case "instruction": return 2;
    case "modelPref": return 3;
  }
}

/** One-line human summary of an apply result (for the receipt header). */
export function formatImportApplyResult(result: ImportApplyResult): string {
  const { credentials, mcpServers, instructions, modelPref } = result.applied;
  const parts: string[] = [];
  if (credentials > 0) parts.push(`${credentials} login${credentials === 1 ? "" : "s"}`);
  if (mcpServers > 0) parts.push(`${mcpServers} MCP server${mcpServers === 1 ? "" : "s"}`);
  if (instructions > 0) parts.push(`${instructions} instruction file${instructions === 1 ? "" : "s"}`);
  if (modelPref > 0) parts.push("model preference");
  const head = parts.length > 0 ? `Imported ${parts.join(" · ")}.` : "Nothing new to import.";
  const body = [...result.notes, ...result.failures.map((f) => `⚠ ${f}`)];
  return body.length > 0 ? `${head}\n${body.map((l) => `  ${l}`).join("\n")}` : head;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskCaughtErrorText } from "../environment-variable-name.js";
