/**
 * Anthropic's own computer-use tool driving the same {@link ComputerUseController} as the generic
 * tools, over the Messages API. Two versions:
 *   - `computer_toolset_20260801` (no beta header): each action is a member tool (`left_click`,
 *     `type`, ...) with `toolset_name: "computer"`, and results echo `toolset_name`.
 *   - `computer_20251124` (header `anthropic-beta: computer-use-2025-11-24`): one `computer` tool
 *     whose input names the action in `action`.
 * Coordinates are pixels on the screenshots returned. Wire shape: Anthropic's "Computer use tool"
 * documentation as of 2026-10-08.
 */
import { ComputerActionError, COMPUTER_MAX_SCROLL_AMOUNT, COMPUTER_MAX_TYPE_CHARS, parseComputerAction, type ComputerAction, type ComputerPoint, type ComputerScreen } from "./actions.js";
import type { ComputerUseController } from "./controller.js";
import { checkScreenshotWindow, windowAnthropicMessages, pair, performNativeCall, postJson, type NativeCallOutcome, type NativeComputerUseResult } from "./native.js";
import { DesktopBootOvertakenError } from "./boot-overtaken.js";
import { anthropicImageLimitFor, COMPUTER_IMAGE_LIMITS, outcomeForModel, screenScalerFor, type ScreenScaler } from "./screen-scale.js";

/** The tool versions this adapter speaks. */
export type AnthropicComputerToolVersion = "computer_toolset_20260801" | "computer_20251124";

/**
 * Members of the toolset a desktop carries out only when it can capture an exact screen region
 * ({@link ComputerUseController.supportsZoom}); the tool entry disables them on any other desktop.
 */
export const ANTHROPIC_DISABLED_MEMBERS = Object.freeze(["zoom"]);

/** What the desktop can do beyond the actions every desktop carries out. */
export interface AnthropicComputerCapabilities {
  /** The desktop captures an exact screen region, so `zoom` is enabled. @default false */
  readonly zoom?: boolean;
}

/** The text Anthropic asks for on each call of a batch after one that failed. */
export const ANTHROPIC_NOT_EXECUTED = "Not executed: an earlier computer action in this turn failed.";

/**
 * The `tools` entry and the extra headers for a tool version on a screen. `zoom` is enabled only when
 * `capabilities.zoom` says the desktop can capture an exact region: `configs: { zoom: { enabled: true } }`
 * on the toolset, `enable_zoom: true` on `computer_20251124`.
 */
export function anthropicComputerTool(version: AnthropicComputerToolVersion, screen: ComputerScreen, capabilities: AnthropicComputerCapabilities = {}): {
  readonly tool: Record<string, unknown>;
  readonly headers: Record<string, string>;
} {
  const zoom = capabilities.zoom === true;
  if (version === "computer_toolset_20260801") {
    const configs = Object.fromEntries(ANTHROPIC_DISABLED_MEMBERS.map((member) => [member, { enabled: zoom }]));
    return { tool: { type: version, configs }, headers: {} };
  }
  return {
    tool: { type: version, name: "computer", display_width_px: screen.width, display_height_px: screen.height, display_number: 1, ...(zoom ? { enable_zoom: true } : {}) },
    headers: { "anthropic-beta": "computer-use-2025-11-24" }
  };
}

/**
 * Turns one Anthropic computer action into actions. `pointer` is where the mouse is, for a click or
 * scroll with no `coordinate`. `zoom` (`region: [x0, y0, x1, y1]`, the end corner exclusive) is carried
 * out only when `capabilities.zoom` is set.
 *
 * @throws ComputerActionError for an action this desktop does not carry out, or bad arguments.
 */
export function parseAnthropicComputerAction(
  action: string,
  input: Record<string, unknown>,
  screen: ComputerScreen,
  pointer: ComputerPoint = { x: Math.floor(screen.width / 2), y: Math.floor(screen.height / 2) },
  capabilities: AnthropicComputerCapabilities = {}
): ComputerAction[] {
  if (input === null || typeof input !== "object" || Array.isArray(input)) throw new ComputerActionError("computer tool input must be an object");
  const point = (name: string, fallback?: ComputerPoint): ComputerPoint => {
    if (input[name] === undefined && fallback !== undefined) return fallback;
    const { x, y } = pair(input[name], name);
    return { x: pixel(x, screen.width, `${name}[0]`), y: pixel(y, screen.height, `${name}[1]`) };
  };
  // The legacy tool carries the action name in its input. Reject other unused fields rather than
  // doing something different from the mouse or keyboard operation the model requested.
  const fields = (...allowed: string[]): void => {
    for (const key of Object.keys(input)) {
      if (key === "action" && input.action === action) continue;
      if (!allowed.includes(key)) throw new ComputerActionError(`'${key}' is not supported on ${action}`);
    }
  };
  const modifiers = (): string[] | undefined => {
    if (!Object.hasOwn(input, "text") || input.text === undefined) return undefined;
    if (typeof input.text !== "string") throw new ComputerActionError("text must be modifier names separated by '+'");
    return input.text.split("+");
  };
  const parse = (raw: unknown) => parseComputerAction(raw, screen);
  const clicks: Record<string, readonly ["left" | "right" | "middle", 1 | 2 | 3]> = {
    left_click: ["left", 1], right_click: ["right", 1], middle_click: ["middle", 1], double_click: ["left", 2], triple_click: ["left", 3]
  };
  const click = Object.hasOwn(clicks, action) ? clicks[action] : undefined;
  if (click !== undefined) {
    fields("coordinate", "text");
    return [parse({ type: "click", ...point("coordinate", pointer), button: click[0], clicks: click[1], modifiers: modifiers() })];
  }
  switch (action) {
    case "cursor_position":
      fields();
      return [parse({ type: action })];
    case "left_mouse_down":
    case "left_mouse_up":
      fields("coordinate");
      return [parse({ type: action, ...(input.coordinate === undefined ? {} : point("coordinate")) })];
    case "hold_key":
      fields("text", "duration");
      return [parse({ type: action, key: input.text, duration: input.duration })];
    case "screenshot":
      return [{ type: "screenshot" }];
    case "zoom":
      if (capabilities.zoom !== true) break;
      fields("region");
      return [parse({ type: "zoom", region: Object.hasOwn(input, "region") ? input.region : undefined })];
    case "mouse_move":
      return [{ type: "move", ...point("coordinate") }];
    case "left_click_drag":
      fields("coordinate", "start_coordinate");
      return [{ type: "drag", from: point("start_coordinate"), to: point("coordinate"), button: "left" }];
    case "scroll": {
      fields("coordinate", "text", "scroll_direction", "scroll_amount");
      // A whole count above the desktop's cap scrolls the cap.
      const amount = Number.isInteger(input.scroll_amount) && (input.scroll_amount as number) > COMPUTER_MAX_SCROLL_AMOUNT ? COMPUTER_MAX_SCROLL_AMOUNT : input.scroll_amount;
      return [parse({ type: "scroll", ...point("coordinate", pointer), direction: input.scroll_direction, amount, modifiers: modifiers() })];
    }
    case "type": {
      if (typeof input.text !== "string" || input.text.length === 0) throw new ComputerActionError("text must be a non-empty string");
      // Chunks split between code points, never inside a surrogate pair.
      const text = input.text;
      const chunks: ComputerAction[] = [];
      for (let start = 0; start < text.length;) {
        let end = Math.min(text.length, start + COMPUTER_MAX_TYPE_CHARS);
        if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!) && /[\uDC00-\uDFFF]/.test(text[end]!)) end -= 1;
        chunks.push({ type: "type", text: text.slice(start, end) });
        start = end;
      }
      return chunks;
    }
    case "key": {
      if (typeof input.text !== "string") throw new ComputerActionError("text must name the key, such as 'Return' or 'ctrl+s'");
      const repeat = input.repeat ?? 1;
      if (typeof repeat !== "number" || !Number.isInteger(repeat) || repeat < 1 || repeat > 100) throw new ComputerActionError("repeat must be an integer from 1 to 100");
      return Array.from({ length: repeat }, () => parse({ type: "key", keys: input.text }));
    }
    case "wait": {
      const seconds = (Object.hasOwn(input, "duration") ? input.duration : undefined) ?? 1;
      if (typeof seconds !== "number" || seconds < 0 || seconds > 10) throw new ComputerActionError("duration must be a number of seconds from 0 to 10");
      return [parse({ type: "wait", ms: Math.round(seconds * 1000) })];
    }
  }
  throw new ComputerActionError(`'${action}' is not an action this desktop carries out`);
}

function pixel(value: unknown, size: number, name: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value >= size) {
    throw new ComputerActionError(`${name} must be an integer from 0 to ${size - 1}; got ${JSON.stringify(value)}`);
  }
  return value;
}

/** Options for {@link runAnthropicComputerUse}. */
export interface AnthropicComputerUseOptions {
  readonly controller: ComputerUseController;
  /** The model id, such as `claude-opus-5-5`. */
  readonly model: string;
  readonly apiKey: string;
  readonly task: string;
  /** @default "computer_toolset_20260801" */
  readonly version?: AnthropicComputerToolVersion;
  /** @default "https://api.anthropic.com/v1/messages" */
  readonly url?: string;
  /** At most this many model calls. @default 15 */
  readonly maxTurns?: number;
  /**
   * The output limit of each reply. Claude 5 models think before they answer, and that counts toward it.
   *
   * @default 32000
   */
  readonly maxTokens?: number;
  /**
   * `"default"` asks the API to re-run a reply its safety classifiers declined on the model Anthropic
   * recommends for that refusal category (beta `server-side-fallback-2026-07-01`; the Claude API and
   * Claude Platform on AWS only). `"none"` sends neither the beta header nor the body field, and a
   * declined reply ends the run with `stopReason` `refusal (<category>)`; use it against an endpoint
   * that rejects the beta. @default "default"
   */
  readonly fallbacks?: "default" | "none";
  /**
   * How many of the latest screenshots each request carries; an older one is replaced by a short text note, and every
   * tool call keeps its result. A whole number of 1 or more, or `Infinity` to keep every screenshot.
   *
   * @default 3
   */
  readonly screenshotWindow?: number;
  /**
   * Fits each screenshot to the tool version's image limit (`computer_toolset_20260801`: 2576 px,
   * about 3.75 megapixels; `computer_20251124`: 1568 px, about 1.15 megapixels), tells the model the
   * scaled screen size, and scales every coordinate it returns back to real screen pixels. A screen
   * that fits is sent as it is. `false` sends the full screen, which the API then scales itself. @default true
   */
  readonly downscaleScreenshots?: boolean;
  /** @default globalThis.fetch */
  readonly fetch?: typeof fetch;
  readonly signal?: AbortSignal;
  /**
   * Record every typed action redacted (only its length is stored). A vendor's tool input has no flag that
   * marks a password field, so this loop cannot classify a field: set this for any run that types a
   * credential. The text is still typed on the desktop. @default false
   */
  readonly sensitiveTyping?: boolean;
}

/**
 * Runs a task with Anthropic's computer-use tool: carries out each `tool_use` block of a reply in
 * order through the controller, stops a batch at the first failure (the rest are answered with
 * {@link ANTHROPIC_NOT_EXECUTED}), and continues until the model stops asking for tools. A Stop or a
 * take-over at any point of the run (even during a vendor request) ends it unfinished, with `stopReason`
 * `desktop control changed during the run`.
 */
export async function runAnthropicComputerUse(options: AnthropicComputerUseOptions): Promise<NativeComputerUseResult> {
  const { controller } = options;
  const screenshotWindow = checkScreenshotWindow(Object.hasOwn(options, "screenshotWindow") ? options.screenshotWindow : undefined);
  const downscale = Object.hasOwn(options, "downscaleScreenshots") ? options.downscaleScreenshots : undefined;
  const version = options.version ?? "computer_toolset_20260801";
  const toolset = version === "computer_toolset_20260801";
  // The whole run, every block and pointer query of every turn, runs in the one controller lifetime it
  // started in: after a Stop or a take-over at any point, even while a vendor request is in flight,
  // nothing more runs and the desktop is not started again.
  const lifetime = controller.lifetime;
  const controlChanged = () => controller.lifetime !== lifetime;
  await controller.start().catch((error: unknown) => { if (!(error instanceof DesktopBootOvertakenError)) throw error; }); // a Stop: ends below
  // Zoom is offered, and carried out, only on a desktop that captures an exact region.
  const capabilities = { zoom: controller.supportsZoom };
  // The model is shown (and aims at) the scaled screen; the controller keeps working in real pixels.
  const scaler = screenScalerFor(controller.screen, COMPUTER_IMAGE_LIMITS[anthropicImageLimitFor(version)], downscale);
  // Without downscaling, a zoom keeps the cap it always had: the 1568 px edge the API takes unscaled.
  const zoomCap = downscale === false ? COMPUTER_IMAGE_LIMITS.anthropic.maxEdge : undefined;
  const { tool, headers: toolHeaders } = anthropicComputerTool(version, scaler.model, capabilities);
  const fallbacks = options.fallbacks ?? "default"; if (fallbacks !== "default" && fallbacks !== "none") throw new TypeError('fallbacks must be "default" or "none"');
  const betas = [toolHeaders["anthropic-beta"], fallbacks === "default" ? "server-side-fallback-2026-07-01" : undefined].filter((beta) => beta !== undefined);
  const headers = betas.length > 0 ? { "anthropic-beta": betas.join(",") } : {};
  const messages: Record<string, unknown>[] = [{ role: "user", content: options.task }];
  const calls: { name: string; outcome: NativeCallOutcome }[] = [];
  let pointer: ComputerPoint | undefined;
  // After a failed call the pointer may have moved anyway: ask the desktop before aiming at it.
  let pointerUncertain = false;
  let text = "";
  const maxTurns = options.maxTurns ?? 15;
  for (let turn = 1; turn <= maxTurns; turn += 1) {
    if (controlChanged()) return { text, calls, turns: turn - 1, finished: false, stopReason: "desktop control changed during the run" };
    const reply = await postJson(localOnlyFetch(options.fetch ?? globalThis.fetch), "Anthropic", options.url ?? "https://api.anthropic.com/v1/messages", {
      "x-api-key": options.apiKey,
      "anthropic-version": "2023-06-01",
      ...headers
    }, {
      model: options.model,
      max_tokens: options.maxTokens ?? 32_000,
      tools: [tool],
      messages: windowAnthropicMessages(messages, screenshotWindow),
      ...(fallbacks === "default" ? { fallbacks } : {})
    }, options.signal);
    // A Stop or a take-over while the request was in flight ends the run before any of its reply runs.
    if (controlChanged()) return { text, calls, turns: turn, finished: false, stopReason: "desktop control changed during the run" };
    // A declined or cut-off reply is not an answer: its partial content is dropped, and the run ends unfinished.
    const stopped = earlyStop(reply);
    if (stopped !== undefined) return { text: stopped.text ?? text, calls, turns: turn, finished: false, stopReason: stopped.reason };
    const content = Array.isArray(reply.content) ? (reply.content as Record<string, unknown>[]) : [];
    messages.push({ role: "assistant", content });
    text = content.flatMap((block) => (block.type === "text" && typeof block.text === "string" ? [block.text] : [])).join("").trim() || text;
    const uses = content.filter((block) => block.type === "tool_use");
    if (reply.stop_reason !== "tool_use" || uses.length === 0) return { text, calls, turns: turn, finished: true };
    const results: Record<string, unknown>[] = [];
    let failed = false;
    for (const use of uses) {
      const input = use.input as Record<string, unknown>;
      const action = toolset ? String(use.name) : String(input?.action);
      const echo = toolset ? { toolset_name: "computer" } : {};
      if (failed) {
        results.push({ type: "tool_result", tool_use_id: use.id, ...echo, is_error: true, content: ANTHROPIC_NOT_EXECUTED });
        continue;
      }
      const tool = `anthropic.${action}`;
      const callOptions = { lifetime, ...(options.sensitiveTyping === true ? { sensitiveTyping: true } : {}), ...(options.signal !== undefined ? { signal: options.signal } : {}) };
      let located: NativeCallOutcome | undefined;
      if (pointerUncertain && IMPLICIT_TARGET.has(action) && input !== null && typeof input === "object" && input.coordinate === undefined) {
        located = await performNativeCall(controller, tool, () => [{ type: "cursor_position" }], callOptions);
        if (located.ok && located.cursorPosition === undefined) located = { ...located, ok: false, error: "the pointer position could not be read" };
        if (located.ok) pointer = scaler.toModel(located.cursorPosition!);
      }
      let nextPointer = pointer;
      const outcome = located?.ok === false ? located : await performNativeCall(controller, tool, () => {
        const actions = parseAnthropicComputerAction(action, input, scaler.model, pointer, capabilities);
        for (const parsed of actions) nextPointer = pointerAfter(parsed) ?? nextPointer;
        return actions.map((parsed) => realAction(parsed, scaler, controller.screen, zoomCap));
      }, callOptions).then((done) => (located === undefined ? done : { ...done, seqs: [...located.seqs, ...done.seqs] }));
      if (outcome.ok) {
        pointer = outcome.cursorPosition !== undefined ? scaler.toModel(outcome.cursorPosition) : nextPointer;
        if (pointer !== undefined) pointerUncertain = false;
      } else {
        pointer = undefined;
        pointerUncertain = true;
      }
      // What the model is told: an image over the limit that cannot be scaled becomes an error here, never an oversize image.
      // A toolset member that answers without an image is not held to the image limit.
      const withImage = !toolset || action === "screenshot" || action === "zoom";
      const seen = outcomeForModel(withImage ? outcome : withoutImage(outcome), scaler);
      // A screenshot or a zoom has no effect, so it fails as a call; any other action has already run (see below).
      const unscalable = outcome.ok && !seen.ok && !IMAGE_ONLY.has(action);
      calls.push({ name: action, outcome: unscalable ? withoutImage(outcome) : seen.ok === outcome.ok ? outcome : seen });
      // A Stop or a take-over during the block ends the run here, before another request to the vendor.
      if (controlChanged() || controller.takeoverActive) {
        return { text, calls, turns: turn, finished: false, stopReason: "desktop control changed during the run" };
      }
      // The action ran but its screenshot cannot be sent. Reporting the call as failed would invite a retry of an action that
      // already happened, so the run ends here, as the OpenAI loop does, and the error names the limit.
      if (unscalable) return { text, calls, turns: turn, finished: false, stopReason: seen.error ?? "the screenshot could not be scaled" };
      failed = !seen.ok;
      results.push(toolResult(String(use.id), echo, seen, withImage));
    }
    messages.push({ role: "user", content: results });
  }
  return { text, calls, turns: maxTurns, finished: false };
}

/** An action in the model's pixels as the same action in real pixels, with a zoom that covers too much of a large screen refused in words the model can act on. */
function realAction(action: ComputerAction, scaler: ScreenScaler, screen: ComputerScreen, zoomCap: number | undefined): ComputerAction {
  const real = scaler.actionToReal(action);
  if (real.type === "zoom" && zoomCap !== undefined) {
    const [x0, y0, x1, y1] = real.region;
    if (x1 - x0 > zoomCap || y1 - y0 > zoomCap) {
      throw new ComputerActionError(`a zoom region must be at most ${zoomCap} pixels on each side; got ${x1 - x0}x${y1 - y0}. Take a screenshot instead`);
    }
  }
  if (real.type === "zoom" && scaler.scaled) {
    try {
      parseComputerAction(real, screen);
    } catch (error) {
      if (error instanceof ComputerActionError) throw new ComputerActionError("that zoom region covers too much of the screen; zoom a smaller region, or take a screenshot");
      throw error;
    }
  }
  return real;
}

/** A reply that ends the run unfinished: a safety refusal (with its category) or a `max_tokens` cut-off. */
function earlyStop(reply: Record<string, unknown>): { readonly reason: string; readonly text?: string } | undefined {
  if (reply.stop_reason === "refusal") {
    const details = (reply.stop_details ?? {}) as { category?: unknown; explanation?: unknown };
    const category = typeof details.category === "string" ? details.category : "unspecified";
    return { reason: `refusal (${category})`, ...(typeof details.explanation === "string" ? { text: details.explanation } : {}) };
  }
  return reply.stop_reason === "max_tokens" ? { reason: "max_tokens" } : undefined;
}

/** Actions whose only effect is the image they return, so one that fails on its image can be asked again. */
const IMAGE_ONLY = new Set(["screenshot", "zoom"]);

/** Members that aim at the pointer when they carry no `coordinate`. */
const IMPLICIT_TARGET = new Set(["left_click", "right_click", "middle_click", "double_click", "triple_click", "scroll"]);

function pointerAfter(action: ComputerAction): ComputerPoint | undefined {
  if (action.type === "click" || action.type === "move" || action.type === "scroll") return { x: action.x, y: action.y };
  if ((action.type === "left_mouse_down" || action.type === "left_mouse_up") && action.x !== undefined && action.y !== undefined) {
    return { x: action.x, y: action.y };
  }
  return action.type === "drag" ? action.to : undefined;
}

/** The outcome of a call that ran, without the screenshot that could not be sent. */
function withoutImage(outcome: NativeCallOutcome): NativeCallOutcome {
  const { pngBase64: _image, ...rest } = outcome;
  return rest;
}

function toolResult(id: string, echo: Record<string, string>, outcome: NativeCallOutcome, withImage: boolean): Record<string, unknown> {
  if (!outcome.ok) return { type: "tool_result", tool_use_id: id, ...echo, is_error: true, content: outcome.error ?? "failed" };
  const content: Record<string, unknown>[] = [];
  if (outcome.cursorPosition !== undefined) {
    const { x, y } = outcome.cursorPosition;
    content.push({ type: "text", text: `Cursor position: (${x}, ${y})` });
  }
  if (withImage && outcome.pngBase64 !== undefined) {
    content.push({ type: "image", source: { type: "base64", media_type: "image/png", data: outcome.pngBase64 } });
  }
  if (!content.length) content.push({ type: "text", text: "OK" });
  return { type: "tool_result", tool_use_id: id, ...echo, content };
}
import { localOnlyFetch } from "@omega/core";
