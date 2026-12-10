import type { AgentSpec, ToolCall, ToolResult } from "@omega/core";
import type { ToolCapableMemberRuntime } from "../society/tool-member-runner.js";
import type { InstructionFileEvents } from "./instruction-file-events.js";

// The project renderer's section is terminal and has no end delimiter: anything after its first
// heading line could have come from the untrusted directory.
const projectHeadingLine = /^Project instructions below are loaded from Omega chat setup and local repo instruction files\.$/m;

/** Refresh the uncomposed spec, not a new agent: RSI may have changed any of its fields. */
export function refreshInstructionSpec(
  spec: AgentSpec, previous: string | undefined, next: string | undefined,
  renderDefault: (project: string | undefined) => string,
): AgentSpec {
  if (previous === next) return spec;
  // A restored spec can already contain the layers we just hydrated from that same session.
  if (next && (!previous || next.startsWith(previous)) && spec.instructions.includes(next)) return spec;
  if (spec.instructions === renderDefault(previous)) {
    // chatAgent also registers the matching tool-aware member prompt for this exact text.
    return { ...spec, instructions: renderDefault(next) };
  }
  if (previous) {
    // Take the earlier block out whole, and only when it is there verbatim with no other copy of its lines beside it.
    // A block that is not found verbatim fails closed, whatever is left of it (an edited, reordered or re-wrapped
    // copy, a part of a line, or nothing): the default prompt for the next state, with no earlier project text and no
    // text patched in place. So does a verbatim block with a copy of its frame lines beside it (a stale or edited
    // copy, a heading copied into a repo file).
    const at = spec.instructions.indexOf(previous);
    if (at < 0) return { ...spec, instructions: renderDefault(next) };
    const prefix = spec.instructions.slice(0, at);
    const suffix = spec.instructions.slice(at + previous.length);
    if ((prefix + suffix).search(projectHeadingLine) >= 0 || carriesBlockLines(prefix + suffix, previous, blockFrameLine)) {
      return { ...spec, instructions: renderDefault(next) };
    }
    return { ...spec, instructions: (next ? prefix + next : prefix.replace(/\n\n$/, "")) + suffix };
  }
  // No earlier block to take out (a restored snapshot): anything from a project heading on is dropped.
  const stale = spec.instructions.search(projectHeadingLine);
  const kept = stale < 0 ? spec.instructions : spec.instructions.slice(0, stale).replace(/\n+$/, "");
  return { ...spec, instructions: [kept, next].filter(Boolean).join("\n\n") };
}

// Whether a non-blank line of the earlier block (those `only` accepts, when given) appears as a line of `text`, with
// whitespace at either end ignored.
function carriesBlockLines(text: string, block: string, only?: (line: string) => boolean): boolean {
  const lines = new Set(text.split("\n").map(line => line.trim()).filter(Boolean));
  return block.split("\n").some(line => line.trim().length > 0 && (only === undefined || only(line.trim())) && lines.has(line.trim()));
}

// The lines the project renderer writes around repo text: its two heading lines, a section's `## ` title and its
// `Source:` line. Beside a verbatim block, a copy of one of these marks a stale or edited copy of the block; a line of
// repo text (a `# Tools` heading in CLAUDE.md, say) can also be a line of the prompt itself and is not taken as one.
function blockFrameLine(line: string): boolean {
  return projectHeadingLine.test(line) || /^Follow them when they are compatible with higher-priority system\/developer instructions and safety policy\.$/.test(line)
    || /^## \S/.test(line) || /^Source: \S/.test(line);
}

// Legacy snapshots embedded the project renderer's unescaped, terminal section. It has no
// end delimiter: anything after its heading could have come from the untrusted directory.
const legacyProjectHeading = /^Project instructions below are loaded from Omega chat setup and local repo instruction files\.\nFollow them when they are compatible with higher-priority system\/developer instructions and safety policy\.\n/m;

export function restoreInstructionSpec(
  saved: AgentSpec, current: string | undefined, renderDefault: (project: string | undefined) => string,
): AgentSpec {
  const heading = saved.instructions.search(legacyProjectHeading);
  const clean = heading < 0 ? saved : {
    ...saved, instructions: saved.instructions.slice(0, heading).replace(/\n\n$/, ""),
  };
  return refreshInstructionSpec(clean, undefined, current, renderDefault);
}

type MemberRun = ToolCapableMemberRuntime["run"];
interface SettlementRuntime extends Pick<ToolCapableMemberRuntime, "tools"> {
  run(agent: Parameters<MemberRun>[0], input: Parameters<MemberRun>[1], options?: NonNullable<Parameters<MemberRun>[2]> & {
    readonly onToolExecutionSettled?: (result: ToolResult, context: { readonly call: ToolCall; readonly turn: number }) => Promise<void> | void;
  }): ReturnType<MemberRun>;
}

/** Member display events omit tool arguments. Observe the runtime completion instead of a plan. */
export function trackMemberInstructionFiles(
  runtime: SettlementRuntime, currentSessionId: () => string, events: InstructionFileEvents,
): SettlementRuntime {
  return {
    ...(runtime.tools !== undefined ? { tools: runtime.tools } : {}),
    run(agent, input, options) {
      const sessionId = currentSessionId();
      return runtime.run(agent, input, { ...options, async onToolExecutionSettled(result, context) {
        if (context?.call) await events.record(sessionId, result, context.call);
        return options?.onToolExecutionSettled?.(result, context);
      } });
    },
  };
}
