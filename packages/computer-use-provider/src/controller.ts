/**
 * {@link ComputerUseController}: the governed executor every tool and vendor adapter goes through.
 *
 * It owns the three things that must hold for every action, whichever tool format asked for it:
 *   - the policy verdict ({@link decideComputerAction}): refused actions never reach the desktop;
 *   - the session record: each action, refusal, failure and screenshot gets the next number;
 *   - the take-over: while a person has control the agent is blind; every action and every
 *     screenshot is refused and recorded as refused, so no image of what the person does is stored.
 */
import type { JsonObject } from "@omega/core";
import { parseComputerAction, type ComputerAction, type ComputerPoint, type ComputerScreen } from "./actions.js";
import type { ComputerDesktop, ComputerViewerEndpoint } from "./desktop.js";
import {
  askComputerActionApprover,
  decideComputerAction,
  type ComputerActionDecision,
  type ComputerUsePolicy
} from "./policy.js";
import { ComputerUseSessionRecord, type ComputerUseScreenshotRef } from "./session-record.js";

/** Turns one tool call's arguments into the actions it takes; throws a `ComputerActionError` for bad arguments. */
export type ComputerToolParser = (args: JsonObject) => readonly ComputerAction[];

function riskRank(risk: string): number {
  return ["low", "medium", "high", "critical"].indexOf(risk);
}

/** A tool call's verdict, with the action that decided it (absent when the arguments did not parse). */
export type ComputerToolCallDecision = ComputerActionDecision & { readonly action?: ComputerAction };

/** An action the policy or the approver refused; it never reached the desktop. */
export class ComputerUseRefusedError extends Error {
  override readonly name = "ComputerUseRefusedError";
}

/** Options for {@link ComputerUseController}. */
export interface ComputerUseControllerOptions {
  /** The desktop to drive. */
  readonly desktop: ComputerDesktop;
  /** How actions are governed. @default threshold "high", no approver, every desktop app allowed */
  readonly policy?: ComputerUsePolicy;
  /** Where events go. @default a new in-memory record */
  readonly record?: ComputerUseSessionRecord;
  /** Take a screenshot after each action and return it with the result. @default true */
  readonly screenshotAfterAction?: boolean;
  /** How long to let the screen redraw after an action before that screenshot, in milliseconds. @default 400 */
  readonly settleMs?: number;
  /** Open a VNC viewer when a take-over starts, if the desktop can. @default true */
  readonly viewerOnTakeover?: boolean;
}

/** What {@link ComputerUseController.perform} did. */
export interface ComputerActionOutcome {
  readonly action: ComputerAction;
  /** The number of the action's event in the record. */
  readonly seq: number;
  readonly decision: ComputerActionDecision;
  /** The observed pixel position, only for a successful `cursor_position` query. */
  readonly cursorPosition?: ComputerPoint;
  /** The screenshot: the one asked for, or the one taken after the action. */
  readonly png?: Uint8Array;
  /** The stored screenshot and its event number. */
  readonly screenshot?: ComputerUseScreenshotRef & { readonly seq: number };
  /** The focused window's title afterwards, when known. */
  readonly activeWindow?: string;
  /** What the desktop said about an action that worked: an app that started and has no window yet. Recorded as the event's detail. */
  readonly note?: string;
}

/** Options for one {@link ComputerUseController.perform} call. */
export interface PerformOptions {
  /** Cancels pending input or a key hold; release finishes before the action settles. */
  readonly signal?: AbortSignal;
  /** The tool name to record. @default "computer" */
  readonly tool?: string;
  /**
   * Set when the policy's approver has already said yes to this call, so an `ask` verdict is not
   * asked again: the generic tools set it only for a call {@link ComputerUseController.noteApprovedCall}
   * recorded, and the vendor adapters only after a confirmation the approver gave. A `deny` verdict is
   * always enforced.
   */
  readonly approvalDecided?: boolean;
}

/** Drives a desktop under a policy, recording every step. */
export class ComputerUseController {
  readonly desktop: ComputerDesktop;
  readonly record: ComputerUseSessionRecord;
  readonly policy: ComputerUsePolicy;
  private readonly screenshotAfterAction: boolean;
  private readonly settleMs: number;
  private readonly viewerOnTakeover: boolean;
  private takeover: { readonly reason: string; readonly viewer?: ComputerViewerEndpoint } | undefined;
  private started = false;
  private stopping: Promise<void> | undefined;
  private takeoverGeneration = 0;
  // Keep each input and its cleanup together: another approved key must not become a shortcut
  // because a concurrent action still owns a modifier. Screenshots do not hold this queue.
  private inputDone: Promise<void> = Promise.resolve();
  private inputLifetime = new AbortController();
  private readonly toolParsers = new Map<string, ComputerToolParser>();
  /** Tool calls the policy's approval handler approved and that have not run yet: call id to the actions approved. */
  private readonly approvedCalls = new Map<string, string>();

  constructor(options: ComputerUseControllerOptions) {
    this.desktop = options.desktop;
    this.policy = options.policy ?? {};
    this.record = options.record ?? new ComputerUseSessionRecord();
    this.screenshotAfterAction = options.screenshotAfterAction ?? true;
    this.settleMs = options.settleMs ?? 400;
    this.viewerOnTakeover = options.viewerOnTakeover ?? true;
  }

  /** The screen every coordinate is checked against. */
  get screen(): ComputerScreen {
    return this.desktop.screen;
  }

  /**
   * Changes whenever a take-over starts or ends or the session stops. Work approved under one lifetime,
   * such as a vendor's batch of actions, must not continue under another.
   */
  get lifetime(): number {
    return this.takeoverGeneration;
  }

  /** Whether a person has control of the desktop. */
  get takeoverActive(): boolean {
    return this.takeover !== undefined;
  }

  /** Starts the desktop, once, and records `session.started`. */
  async start(): Promise<void> {
    if (this.stopping !== undefined) throw new Error("the desktop session is stopping");
    await this.bootDesktop();
    if (!this.started) {
      this.started = true;
      this.record.append({ kind: "session.started", detail: `${this.screen.width}x${this.screen.height}` });
    }
  }

  /**
   * Registers how a tool's arguments become actions, so the approval handler and the authorizer can
   * decide a call before it runs. Every tool factory in this package registers its tools.
   */
  registerTool(name: string, parse: ComputerToolParser): void {
    this.toolParsers.set(name, parse);
  }

  /** The names of the registered tools. */
  toolNames(): string[] {
    return [...this.toolParsers.keys()];
  }

  /**
   * The verdict on a tool call before it runs: the strictest verdict over the actions it maps to.
   * `undefined` for a tool this controller does not know. Arguments that do not parse are denied with
   * the parser's message.
   */
  decideToolCall(name: string, args: JsonObject): ComputerToolCallDecision | undefined {
    const parse = this.toolParsers.get(name);
    if (parse === undefined) return undefined;
    let actions: readonly ComputerAction[];
    try {
      actions = parse(args);
    } catch (error) {
      return { verdict: "deny", risk: "low", reason: error instanceof Error ? error.message : String(error) };
    }
    const order = { allow: 0, ask: 1, deny: 2 } as const;
    let strictest: ComputerToolCallDecision = { verdict: "allow", risk: "low", reason: `'${name}' takes no action` };
    for (const action of actions) {
      const decision = this.decide(action);
      if (order[decision.verdict] > order[strictest.verdict] || (decision.verdict === strictest.verdict && riskRank(decision.risk) > riskRank(strictest.risk))) {
        strictest = { ...decision, action };
      }
    }
    return strictest;
  }

  /**
   * Notes that the approval handler built from this controller's policy
   * (`createComputerUseApprovalHandler`) approved one tool call, asking the approver when the
   * verdict was `ask`. When that call runs, {@link takeApprovedCall} lets the tool skip asking again.
   * A call approved by any other `approveTool` is never noted, so the tool asks the approver itself.
   */
  noteApprovedCall(callId: string, tool: string, args: JsonObject): void {
    const key = this.approvalKey(tool, args);
    if (key === undefined) return;
    this.approvedCalls.set(callId, key);
    // Calls approved and then refused by a later gate never run; keep the map from growing without bound.
    if (this.approvedCalls.size > 256) this.approvedCalls.delete(this.approvedCalls.keys().next().value!);
  }

  /** Drops a noted approval, for a call a later gate refused. */
  forgetApprovedCall(callId: string): void {
    this.approvedCalls.delete(callId);
  }

  /**
   * Whether {@link noteApprovedCall} noted this call, with the same actions it is about to run; the
   * note is used up. `false` for a call with no id, an unnoted id, or arguments edited after approval.
   */
  takeApprovedCall(callId: unknown, tool: string, args: JsonObject): boolean {
    if (typeof callId !== "string") return false;
    const noted = this.approvedCalls.get(callId);
    this.approvedCalls.delete(callId);
    return noted !== undefined && noted === this.approvalKey(tool, args);
  }

  /**
   * Records, as `action.refused`, a tool call that a gate refused before it reached {@link perform}:
   * the runtime's approval handler, a caller's `approveTool`, or the pre-action authorizer. The
   * record then holds every call the agent made, including the ones that never ran.
   */
  recordRefusedCall(tool: string, args: JsonObject, reason: string): void {
    const decision = this.decideToolCall(tool, args);
    this.record.append({
      kind: "action.refused",
      tool,
      ...(decision?.action !== undefined ? { action: decision.action } : {}),
      ...(decision !== undefined ? { risk: decision.risk } : {}),
      detail: reason
    });
  }

  /**
   * Whether the desktop can capture an exact screen region ({@link ComputerDesktop.zoom}). Without it
   * a `zoom` is refused, never answered with a full screenshot, and the vendor tools leave zoom off.
   */
  get supportsZoom(): boolean {
    return typeof this.desktop.zoom === "function";
  }

  /** Whether the desktop reports its pointer position ({@link ComputerDesktop.cursorPosition}). */
  get supportsCursorPosition(): boolean {
    return typeof this.desktop.cursorPosition === "function";
  }

  /** Whether the desktop carries out `hold_key` ({@link ComputerDesktop.supportsHoldKey}). */
  get supportsHoldKey(): boolean {
    return ownOption(this.desktop, "supportsHoldKey") === true;
  }

  /** Whether the desktop carries out `open_url` ({@link ComputerDesktop.supportsOpenUrl}). */
  get supportsOpenUrl(): boolean {
    return ownOption(this.desktop, "supportsOpenUrl") === true;
  }

  /** The apps the desktop can open ({@link ComputerDesktop.openableApps}); all its apps when it does not say. */
  get openableApps(): readonly string[] {
    return ownOption(this.desktop, "openableApps") ?? this.desktop.apps;
  }

  /** The verdict for an action right now, without running it. */
  decide(action: ComputerAction): ComputerActionDecision {
    return decideComputerAction({ action, policy: this.policy, takeoverActive: this.takeoverActive, desktopApps: this.desktop.apps, desktopBrowserApp: ownOption(this.desktop, "browserApp") });
  }

  /**
   * Runs one action under the policy and records it. A screenshot or zoom returns its PNG; any other
   * action returns the screenshot taken after it, unless `screenshotAfterAction` is off.
   *
   * @throws ComputerUseRefusedError when the policy or the approver refused it (recorded as `action.refused`).
   * @throws Error when the desktop failed to carry it out (recorded as `action.failed`).
   */
  async perform(requested: ComputerAction, options: PerformOptions = {}): Promise<ComputerActionOutcome> {
    const tool = options.tool ?? "computer";
    const generation = this.takeoverGeneration;
    const signal = options.signal === undefined ? this.inputLifetime.signal : AbortSignal.any([this.inputLifetime.signal, options.signal]);
    const interrupted = () => this.takeoverActive || generation !== this.takeoverGeneration;
    // One frozen copy is approved, dispatched and recorded: neither the caller nor the approver can edit it.
    let action = frozenCopy(requested);
    let decision: ComputerActionDecision | undefined;
    const assertControl = () => {
      const current = this.decide(action);
      if (current.verdict === "deny" || interrupted()) {
        throw this.refuse(action, tool, current, current.verdict === "deny" ? current.reason : "desktop control changed while the action was pending");
      }
      // The policy may change while an action waits; an approval covers only the decision it answered.
      if (decision !== undefined && current.verdict === "ask" && (decision.verdict !== "ask" || current.risk !== decision.risk)) {
        throw this.refuse(action, tool, current, "the policy decision changed while the action was pending");
      }
    };
    // Also fences the caller's cancellation, after the control check so a take-over still reads as a refusal.
    const fence = () => {
      assertControl();
      signal.throwIfAborted();
    };
    options.signal?.throwIfAborted();
    if (this.stopping !== undefined) throw this.refuseBeforeStart(action, tool); await this.start().catch((error: unknown) => { if (!(error instanceof DesktopBootOvertakenError)) throw error; }); // a Stop overtook the boot: refused below
    // A sandbox may learn its geometry at startup. Validate new forms against that screen before approval.
    if (action.type === "hold_key" || action.type === "left_mouse_down" || action.type === "left_mouse_up" ||
      action.type === "cursor_position" || action.type === "zoom" || action.type === "open_url" || ((action.type === "click" || action.type === "scroll") && Object.hasOwn(action, "modifiers"))) {
      try {
        action = frozenCopy(parseComputerAction(action, this.screen));
      } catch (error) {
        // Recorded without the arguments that failed validation.
        this.record.append({ kind: "action.refused", tool, detail: maskKnownCredentialValues(error instanceof Error ? error.message : String(error)) });
        throw error;
      }
    }
    decision = this.decide(action);
    if (action.type === "zoom" && !this.supportsZoom) {
      throw this.refuse(action, tool, decision, "this desktop cannot capture an exact screen region, so zoom is refused; take a screenshot instead");
    }
    if (action.type === "open_url" && !this.supportsOpenUrl) {
      throw this.refuse(action, tool, decision, "this desktop cannot open a URL, so open_url is refused");
    }
    fence();
    if (decision.verdict === "ask" && options.approvalDecided !== true) {
      const answer = await askComputerActionApprover(this.policy, { action, risk: decision.risk, tool, reason: decision.reason });
      fence();
      if (!answer.approved) throw this.refuse(action, tool, decision, answer.reason);
    }
    fence();
    if (action.type === "screenshot") {
      const png = await this.capture(action, tool, decision);
      fence();
      const activeWindow = await this.desktop.activeWindowTitle().catch(() => undefined);
      fence();
      const event = await this.record.appendScreenshot(png, { tool, ...(activeWindow !== undefined ? { activeWindow } : {}) });
      fence();
      return { action, seq: event.seq, decision, png, screenshot: { ...event.screenshot!, seq: event.seq }, ...(activeWindow !== undefined ? { activeWindow } : {}) };
    }
    if (action.type === "zoom") return this.zoom(action, tool, decision, fence);
    const input = action;
    let cursorPosition: ComputerPoint | undefined;
    let note: string | undefined;
    const dispatched = this.inputDone.then(async () => {
      fence();
      if (input.type !== "cursor_position") {
        await this.desktop.perform(input, { signal, onNote: (said) => { note = said; } });
      } else {
        if (!this.desktop.cursorPosition) throw new Error("this desktop cannot report its pointer position");
        const point = await this.desktop.cursorPosition();
        fence();
        const { x, y } = point;
        if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= this.screen.width || y >= this.screen.height) {
          throw new Error("desktop returned a pointer position outside its screen");
        }
        cursorPosition = { x, y };
      }
    });
    this.inputDone = dispatched.catch(() => {});
    try {
      await dispatched;
    } catch (error) {
      if (error instanceof ComputerUseRefusedError) throw error;
      const detail = maskKnownCredentialValues(error instanceof Error ? error.message : String(error));
      this.record.append({ kind: "action.failed", tool, action, risk: decision.risk, detail });
      throw error;
    }
    const title = interrupted() ? undefined : await this.desktop.activeWindowTitle().catch(() => undefined);
    const activeWindow = interrupted() ? undefined : title;
    if (cursorPosition !== undefined) fence();
    const event = this.record.append({ kind: "action", tool, action, risk: decision.risk,
      ...(cursorPosition !== undefined ? { detail: `pointer ${cursorPosition.x},${cursorPosition.y}` } : note !== undefined ? { detail: note } : {}),
      ...(activeWindow !== undefined ? { activeWindow } : {}) });
    const outcome = () => ({ action, seq: event.seq, decision, ...(note !== undefined ? { note } : {}),
      ...(!interrupted() && cursorPosition !== undefined ? { cursorPosition } : {}),
      ...(!interrupted() && activeWindow !== undefined ? { activeWindow } : {}) });
    // A brief take-over that already ended, or a cancellation, still invalidates this action's pending capture.
    const dropCapture = () => interrupted() || signal.aborted;
    if (!this.screenshotAfterAction || dropCapture()) return outcome();
    if (this.settleMs > 0) await new Promise((resolve) => setTimeout(resolve, this.settleMs));
    if (dropCapture()) return outcome();
    const png = await this.desktop.screenshot();
    if (dropCapture()) return outcome();
    const shot = await this.record.appendScreenshot(png, { tool });
    if (dropCapture()) return outcome();
    return { ...outcome(), png, screenshot: { ...shot.screenshot!, seq: shot.seq } };
  }

  // Declared here, not with the other fields, so the lines the docs cite above keep their numbers.
  /** The take-over being set up, in the generation it started; a concurrent startTakeover joins it. */
  private takeoverSetup: { readonly generation: number; readonly promise: Promise<{ readonly viewer?: ComputerViewerEndpoint }> } | undefined;

  /**
   * Hands the desktop to a person. Until {@link endTakeover}, every action and screenshot the agent
   * asks for is refused. Returns a loopback VNC endpoint when the desktop can open one.
   *
   * @throws Error when the desktop cannot start or the viewer cannot open; the take-over stays in force
   *   (without a viewer) until {@link endTakeover}.
   */
  async startTakeover(reason = "a person took control"): Promise<{ readonly viewer?: ComputerViewerEndpoint }> {
    // A second request while this take-over is being set up gets that set-up's result, not an early `{}`.
    if (this.takeoverSetup?.generation === this.takeoverGeneration) return this.takeoverSetup.promise;
    if (this.takeover !== undefined) return this.takeover.viewer !== undefined ? { viewer: this.takeover.viewer } : {};
    // Stop already ended any take-over; one set now would outlive the session and deny the next.
    if (this.stopping !== undefined) throw new Error("the desktop session is stopping");
    const generation = ++this.takeoverGeneration;
    // Deny new actions immediately, including while desktop startup or viewer creation is pending.
    this.takeover = { reason };
    const setup = { generation, promise: this.setUpTakeover(reason, generation) };
    this.takeoverSetup = setup;
    try {
      return await setup.promise;
    } finally {
      if (this.takeoverSetup === setup) this.takeoverSetup = undefined;
    }
  }

  /**
   * Drains the agent's input, starts the desktop and opens the viewer for a take-over already in force.
   * A failure fails closed: the take-over stays, with no viewer, and the error is rethrown, so the agent
   * is denied until an explicit {@link endTakeover}.
   */
  private async setUpTakeover(reason: string, generation: number): Promise<{ readonly viewer?: ComputerViewerEndpoint }> {
    let started = false;
    try {
      await this.endInputScope();
      await this.start();
      if (generation !== this.takeoverGeneration) return {};
      this.record.append({ kind: "takeover.started", detail: reason });
      started = this.takeoverRecorded = true;
      if (this.viewerOnTakeover && this.desktop.openViewer !== undefined) {
        const viewer = await this.desktop.openViewer();
        if (generation !== this.takeoverGeneration) {
          await viewer.close();
          return {};
        }
        this.takeover = { reason, viewer };
        return { viewer };
      }
      return {};
    } catch (error) { if (error instanceof DesktopBootOvertakenError) return {}; // the Stop ended this take-over
      // The take-over is in force even though it could not be set up; record it, so its end has a start.
      if (!started && generation === this.takeoverGeneration) {
        const detail = maskKnownCredentialValues(error instanceof Error ? error.message : String(error));
        this.record.append({ kind: "takeover.started", detail: `${reason} (set-up failed: ${detail})` });
        this.takeoverRecorded = true;
      }
      throw error;
    }
  }

  /** Hands the desktop back to the agent and closes the viewer. Does nothing when no take-over is active. */
  async endTakeover(note = "handed back to the agent"): Promise<void> {
    const current = this.takeover;
    if (current === undefined) return;
    ++this.takeoverGeneration;
    this.takeover = undefined;
    // Read before the close: a take-over started while the viewer closes keeps its own flag.
    const recorded = this.takeoverRecorded;
    this.takeoverRecorded = false;
    await current.viewer?.close();
    // A take-over ended before its set-up recorded it (a Stop during the boot) left nothing to end in the record.
    if (recorded) this.record.append({ kind: "takeover.ended", detail: note });
  }

  /** Ends any take-over, stops the desktop and records `session.stopped`. */
  stop(): Promise<void> {
    this.stopping ??= this.stopSession().finally(() => { this.stopping = undefined; });
    return this.stopping;
  }

  private async stopSession(): Promise<void> {
    ++this.takeoverGeneration; ++this.sessionEpoch; // the epoch tells a boot still in flight that it was overtaken
    this.overtakenBoots = this.boots; // a start after this Stop waits for those boots only up to a bound
    await this.endInputScope();
    await this.endTakeover("the session stopped");
    await this.desktop.stop();
    if (this.started) {
      this.started = false;
      this.record.append({ kind: "session.stopped" });
    }
  }

  private endInputScope(): Promise<void> {
    this.inputLifetime.abort();
    this.inputLifetime = new AbortController();
    return this.inputDone;
  }

  private async capture(action: ComputerAction, tool: string, decision: ComputerActionDecision): Promise<Uint8Array> {
    try {
      return await this.desktop.screenshot();
    } catch (error) {
      const detail = maskKnownCredentialValues(error instanceof Error ? error.message : String(error));
      this.record.append({ kind: "action.failed", tool, action, risk: decision.risk, detail });
      throw error;
    }
  }

  /**
   * Captures a zoom's region, checks the image is exactly the region, and records the action (with its
   * region) and then the image, as `action` and `screenshot` events.
   */
  private async zoom(action: ComputerZoomAction, tool: string, decision: ComputerActionDecision, fence: () => void): Promise<ComputerActionOutcome> {
    let png: Uint8Array;
    try {
      png = checkZoomPng(await this.desktop.zoom!(action.region), action.region);
    } catch (error) {
      const detail = maskKnownCredentialValues(error instanceof Error ? error.message : String(error));
      this.record.append({ kind: "action.failed", tool, action, risk: decision.risk, detail });
      throw error;
    }
    fence();
    const activeWindow = await this.desktop.activeWindowTitle().catch(() => undefined);
    fence();
    const event = this.record.append({ kind: "action", tool, action, risk: decision.risk, ...(activeWindow !== undefined ? { activeWindow } : {}) });
    const shot = await this.record.appendScreenshot(png, { tool, ...(activeWindow !== undefined ? { activeWindow } : {}) });
    fence();
    return { action, seq: event.seq, decision, png, screenshot: { ...shot.screenshot!, seq: shot.seq }, ...(activeWindow !== undefined ? { activeWindow } : {}) };
  }

  // Declared here, after the code the docs cite, so those lines keep their numbers.
  /** Bumped by each Stop: a desktop boot that started in an earlier epoch was overtaken by a Stop. */
  private sessionEpoch = 0;
  /** Boots run one at a time, so a boot after a Stop waits until a boot the Stop overtook is torn down. */
  private boots: Promise<void> = Promise.resolve();
  /** The boots in flight when the last Stop landed: a later boot waits for them at most {@link OVERTAKEN_BOOT_WAIT_MS}. */
  private overtakenBoots: Promise<void> | undefined;
  /** Counts the boots that called `desktop.start()`; a late teardown leaves alone a desktop a newer boot started. */
  private bootSerial = 0;
  /** The session epoch the latest boot to call `desktop.start()` ran in. */
  private bootSerialEpoch = 0;
  /** Whether the take-over in force has its `takeover.started` in the record, so its end gets a `takeover.ended`. */
  private takeoverRecorded = false;

  /**
   * Starts the desktop. A Stop that lands while the desktop is still booting fails closed: once the boot
   * settles (or fails), the Stop's own removal is awaited, and the desktop is stopped again if it is still
   * running, so a Stop never leaves a desktop running behind it. The start then rejects with
   * {@link DesktopBootOvertakenError}, whose `cause` is the boot's error or the teardown's, so a Stop always
   * reads as a Stop; without a Stop, a failed boot rejects with its own error.
   */
  private bootDesktop(): Promise<void> {
    const epoch = this.sessionEpoch;
    let serial = 0;
    // Joins a Stop still removing the desktop rather than racing it with a second removal. A newer boot that
    // stopped waiting for this one (the bound below) owns the desktop while its session lives: it is that
    // session's to stop. Once that session was stopped too, nothing owns it, so it is stopped here.
    const tearDown = async () => {
      await this.stopping?.catch(() => undefined);
      const newerSessionOwnsIt = serial !== this.bootSerial && this.bootSerialEpoch === this.sessionEpoch;
      if (!newerSessionOwnsIt && this.desktop.isRunning()) await this.desktop.stop();
    };
    // After a Stop, a desktop.start() that never settles must not block every later start.
    const ready = this.boots === this.overtakenBoots ? waitAtMost(this.boots, OVERTAKEN_BOOT_WAIT_MS) : this.boots;
    const boot = ready.then(async () => {
      if (epoch !== this.sessionEpoch) throw new DesktopBootOvertakenError();
      serial = ++this.bootSerial;
      this.bootSerialEpoch = epoch;
      let failed: { readonly error: unknown } | undefined;
      try {
        await this.desktop.start();
      } catch (error) {
        failed = { error };
        // A failed boot holds no desktop: a late boot it stopped waiting for is no longer left to this session.
        if (serial === this.bootSerial) this.bootSerialEpoch = -1;
      }
      if (epoch === this.sessionEpoch) {
        if (failed !== undefined) throw failed.error;
        return;
      }
      // Overtaken by a Stop, whether the boot finished or failed (a Stop's removal often makes it fail).
      try {
        await tearDown();
      } catch (error) {
        const cause = failed === undefined ? error : new AggregateError([failed.error, error], "the desktop boot and its teardown both failed");
        throw new DesktopBootOvertakenError({ cause });
      }
      throw new DesktopBootOvertakenError(failed !== undefined ? { cause: failed.error } : undefined);
    });
    this.boots = boot.then(() => undefined, () => undefined);
    return boot;
  }

  private approvalKey(tool: string, args: JsonObject): string | undefined {
    const parse = this.toolParsers.get(tool);
    if (parse === undefined) return undefined;
    const { callId: _callId, ...rest } = args;
    try {
      return `${tool} ${JSON.stringify(parse(rest))}`;
    } catch {
      return undefined;
    }
  }

  /**
   * Refuses an action that arrived while a Stop is in progress, before the desktop is started or anyone is
   * asked. The action is recorded only when it is valid on this screen, like a refusal after validation.
   */
  private refuseBeforeStart(action: ComputerAction, tool: string): ComputerUseRefusedError {
    const reason = "the desktop session is stopping";
    let checked: ComputerAction | undefined;
    try {
      checked = frozenCopy(parseComputerAction(action, this.screen));
    } catch {
      checked = undefined;
    }
    if (checked !== undefined) return this.refuse(checked, tool, this.decide(checked), reason);
    this.record.append({ kind: "action.refused", tool, detail: reason });
    return new ComputerUseRefusedError(reason);
  }

  private refuse(action: ComputerAction, tool: string, decision: ComputerActionDecision, reason: string): ComputerUseRefusedError {
    this.record.append({ kind: "action.refused", tool, action, risk: decision.risk, detail: reason });
    return new ComputerUseRefusedError(reason);
  }
}

function frozenCopy(action: ComputerAction): ComputerAction {
  const freeze = (value: unknown): unknown => {
    if (value !== null && typeof value === "object") {
      for (const field of Object.values(value)) freeze(field);
      Object.freeze(value);
    }
    return value;
  };
  return freeze(structuredClone(action)) as ComputerAction;
}

// fw121 r2 (omega-agent ACK): a failed action's or screenshot's detail goes into the session record, which a caller can
// save and which comes back with the run, so a credential value the process holds is masked in it.
import { maskKnownCredentialValues } from "@omega/core";
// zoom: imported last, like the import above, so the lines the docs cite keep their numbers.
import type { ComputerZoomAction } from "./actions.js";
import { checkZoomPng } from "./zoom-capture.js";
import { ownOption } from "./own-options.js";
import { DesktopBootOvertakenError, OVERTAKEN_BOOT_WAIT_MS, waitAtMost } from "./boot-overtaken.js";
