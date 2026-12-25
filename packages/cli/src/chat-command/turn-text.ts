import type { ModelStreamEvent } from "@omega/core";

/** Where a stream event comes from: a run, its model turn and, for a nested agent, its namespace. */
export interface TurnTextSource {
  readonly runId?: string;
  readonly turn?: number;
  readonly ns?: readonly string[];
}

/** One model call. It is only ever compared by identity. */
interface ModelCall {
  /** Its run and namespace. */
  readonly key: string;
  readonly turn: number | undefined;
  completed: boolean;
  /** Cut at the output limit: the next reply goes on with it. */
  cut?: boolean;
  /** The longest part of its answer that broke off and was asked for again. */
  cutPart: string;
}

interface CallText {
  readonly call: ModelCall;
  text: string;
}

/**
 * The text of one chat turn, kept per model call: `model.stream.retracted` withdraws the call it
 * comes from, never the text of an earlier call whose tools ran.
 *
 * The call is told by its run, turn and namespace, not by `model.stream.started` alone: a call
 * whose text was held back is withdrawn without any earlier event.
 */
export class ChatTurnText {
  private readonly current = new Map<string, ModelCall>();
  private streamedText: CallText[] = [];
  private completedText: CallText[] = [];
  private answerText = "";

  /** Streamed text the run did not withdraw. */
  get streamed(): string {
    return this.streamedText.map((entry) => entry.text).join("");
  }

  /** The text ends in a reply that did not come whole: it broke off, or the output limit cut it. */
  get endsCut(): boolean {
    const last = this.streamedText.at(-1)?.call;
    return last !== undefined && (!last.completed || last.cut === true);
  }

  /** The last completed reply with text that the run did not withdraw, with the cut ones it goes on with. */
  get completed(): string {
    let text = "";
    let next: ModelCall | undefined;
    for (const { call, text: part } of [...this.completedText].reverse()) {
      if (next !== undefined && !goesOnWith(next, call)) break;
      text = part + text;
      next = call;
    }
    return text;
  }

  /** The run says that the reply of `source` was cut at the output limit. */
  cut(source: TurnTextSource): void {
    const call = this.current.get(keyOf(source));
    if (call !== undefined && call.turn === source.turn) call.cut = true;
  }

  /**
   * The last reply completed after the last withdrawal. Empty when none followed: the reply of a
   * finished turn is then only in the run's output, and an earlier reply must not stand in for it.
   * Empty too when that reply goes on with a cut one: alone it is only the end of the answer.
   */
  get answer(): string {
    return this.answerText;
  }

  clear(): void {
    this.current.clear();
    this.streamedText = [];
    this.completedText = [];
    this.answerText = "";
  }

  /**
   * Follow the call an event belongs to. `text` is the event's own text, already flattened. `cut`: the
   * event withdraws a part that broke off, before the same call is sent again.
   */
  observe(event: ModelStreamEvent, text: string, source: TurnTextSource = {}, cut = false): void {
    const call = this.callOf(event, source);
    if (cut) call.cutPart = longer(call.cutPart, this.textOf(call));
    if (event.kind === "model.stream.retracted") {
      this.streamedText = this.streamedText.filter((entry) => entry.call !== call);
      this.completedText = this.completedText.filter((entry) => entry.call !== call);
      this.answerText = "";
    } else if (event.kind === "model.stream.delta" && text.length > 0) {
      const last = this.streamedText.at(-1);
      if (last?.call === call) last.text += text;
      else this.streamedText.push({ call, text });
    } else if (event.kind === "model.stream.completed") {
      call.completed = true;
      call.cutPart = "";
      if (text.length > 0) {
        const before = this.completedText.at(-1)?.call;
        this.completedText.push({ call, text });
        this.answerText = before !== undefined && goesOnWith(call, before) ? "" : text;
      }
    }
  }

  /** No whole answer came for a call that was sent again: the longest part it gave is its text again. True when there was one. */
  restoreCutParts(): boolean {
    let restored = false;
    for (const call of this.current.values()) {
      const text = this.textOf(call);
      if (call.cutPart === "" || longer(text, call.cutPart) === text) continue;
      this.streamedText = this.streamedText.filter((entry) => entry.call !== call);
      this.streamedText.push({ call, text: call.cutPart });
      restored = true;
    }
    return restored;
  }

  private textOf(call: ModelCall): string {
    return this.streamedText
      .filter((entry) => entry.call === call)
      .map((entry) => entry.text)
      .join("");
  }

  private callOf(event: ModelStreamEvent, source: TurnTextSource): ModelCall {
    const key = keyOf(source);
    const known = this.current.get(key);
    // A nested agent started twice repeats its namespace and turn numbers, so a start after a
    // completed reply is a new call too.
    const starts = event.kind === "model.stream.started" && known?.completed === true;
    if (known !== undefined && known.turn === source.turn && !starts) return known;
    if (event.kind === "model.stream.retracted") {
      // The next call wrote the whole answer again, so the part of an earlier call is withdrawn late.
      const earlier = this.streamedText
        .filter(({ call }) => call.key === key && call.turn === source.turn)
        .at(-1);
      if (earlier !== undefined) return earlier.call;
    }
    const call: ModelCall = { key, turn: source.turn, completed: false, cutPart: "" };
    this.current.set(key, call);
    return call;
  }
}

function keyOf(source: TurnTextSource): string {
  return [source.runId ?? "", ...(source.ns ?? [])].join("\u0000");
}

/** `call` writes on where the output limit cut `before`. */
function goesOnWith(call: ModelCall, before: ModelCall): boolean {
  return before.cut === true && before !== call && before.key === call.key;
}

/** The one that says more; the first when both say as much. */
function longer(first: string, second: string): string {
  return second.trim().length > first.trim().length ? second : first;
}
