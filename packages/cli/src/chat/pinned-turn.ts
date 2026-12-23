import type { AgentSpec, Message, RunInput } from "@omega/core";

/**
 * Where a direct turn puts its pinned files.
 *
 * A provider reuses its cache for a request only up to the first byte that differs from an earlier one. So a turn with
 * pinned files sends them as a message of their own, first in the conversation and out of the prompt, and moves
 * everything the chat rewrites from turn to turn behind them: the self-awareness section with its counters, the project
 * memory blocks, the wake-up brief with its time, the earlier-run hint and the recalled memory. The files are read again
 * for every turn, so a changed file is sent anew. A turn without pinned files is returned as it came.
 *
 * `pinned` is the text `applyPinnedContext` added to the prompt. `perTurn` names the texts the chat added to
 * `spec.instructions` for this turn; an empty or absent one is skipped. It is undefined when the chat keeps one prompt for
 * all its turns (stable-prompt.ts): what changes is behind the user's message already, so only the files move.
 */
export function layOutPinnedTurn(
  spec: AgentSpec,
  input: RunInput,
  pinned: string,
  perTurn: readonly (string | undefined)[] | undefined,
): { readonly spec: AgentSpec; readonly input: RunInput } {
  if (pinned.length === 0) return { spec, input };
  let instructions = spec.instructions;
  const moved: string[] = [];
  for (const section of perTurn === undefined
    ? []
    : [selfAwarenessSection(instructions), ...perTurn]) {
    if (section === undefined || section.length === 0 || !instructions.includes(`\n\n${section}`))
      continue;
    instructions = withoutLast(instructions, `\n\n${section}`);
    moved.push(section);
  }
  return {
    spec: {
      ...spec,
      instructions,
      ...(spec.memory !== undefined && perTurn !== undefined
        ? { memory: { ...spec.memory, recallPlacement: "turn" as const } }
        : {}),
    },
    input: {
      ...input,
      input:
        typeof input.input === "string"
          ? withoutLast(input.input, pinned)
          : input.input.map((part) =>
              part.type === "text" ? { ...part, text: withoutLast(part.text, pinned) } : part,
            ),
      history: [
        // Pinned: a full context window drops older turns, never this message. Breakpoint: Anthropic caches up to here.
        {
          role: "user",
          content: pinned.trimStart(),
          metadata: {
            omegaContextPinned: true,
            omegaStableCacheBreakpoint: true,
            omegaSyntheticTurn: "pinned-context",
          },
        },
        ...(input.history ?? []),
        // Anthropic and Responses keep a turn hint here. Chat Completions sends it inside the user's message, as a reminder.
        ...(moved.length === 0
          ? []
          : [
              {
                role: "system",
                content: moved.join("\n\n"),
                metadata: { omegaTurnHint: true, omegaSyntheticTurn: "turn-context" },
              } satisfies Message,
            ]),
      ],
    },
  };
}

function withoutLast(text: string, piece: string): string {
  const at = text.lastIndexOf(piece);
  return at < 0 ? text : text.slice(0, at) + text.slice(at + piece.length);
}

/** The section `renderOmegaTuiSelfAwareness` writes. It holds no blank line, so it ends at the first one. */
function selfAwarenessSection(instructions: string): string | undefined {
  return /\n\n(# Omega TUI Self-Awareness\n(?:(?!\n\n)[\s\S])*)/u.exec(instructions)?.[1];
}
