import { messageBoxAtBottom } from "./message-box.js";
import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import { createElement, useEffect, useRef, useState } from "react";
import { Box, render, Text, useInput, useStdin, useStdout } from "ink";
import { markBinOwnsProcess } from "../../bin-process.js";
import { stopStartupProgress } from "../../startup-progress.js"; import { showTypingBehindScreen } from "../../typing-held.js";
import { maybeShowChatUpdateNotice } from "../../chat-command/update-notice.js";
import { CONNECT_VENDORS, DEFAULT_MODELS } from "../../connect/vendor-metadata.js";
import { type ChatStart, type CheckedStart, chatStart, ownFlagValue, readJsonSafe, resolveOmegaDir } from "./fast-boot-start.js";
import { useComposerDraft } from "./composer-draft.js";
import { ASKS_WHAT_TO_DO, Branding, HOW_TO_LEAVE, StartGap } from "./components/Branding.js";
import { Composer, type ComposerSubmitOptions } from "./components/Composer.js";
import { TipsBar } from "./components/TipsBar.js";
import { StatusBar } from "./components/StatusBar.js";
import { DEFAULT_MOTION_LEVEL, type MotionLevel } from "./motion.js";
import {
  DEFAULT_TUI_THEME_NAME,
  detectColorCapability,
  resolveSpinnerFrames,
  resolveTuiTheme, setAutoThemeBackground, setTuiColourDepth,
  type TuiTheme,
} from "./theme.js";
import { configureInstalledThemes } from "./themes.js"; import { answerFor, drawnColourDepth } from "./drawn-colour-depth.js"; import { backgroundWithoutAsking, nodeTerminalBackgroundIo, queryTerminalBackground } from "./terminal-background.js"; import { askedBackground } from "./background-question.js"; import { inkCountsWideSigns, useSignWidths } from "./ink-widths.js"; import { askingWidthsToo, startAsksWidths } from "./sign-widths.js";
import { cliVersion, versionIn } from "../../cli-version.js";
import { installCrashHook } from "../../telemetry/crash-hook.js";
import type { PreparedChatTuiLaunch } from "./entry.js";
import { useTerminalInputGuard } from "./use-terminal-input-guard.js";
import { crashReporter, inputTurn, loadChatApp } from "./load-app.js";
import { openChatWorkspace } from "../workspace-root.js";

/**
 * Text for a failed start. The wording lives in turn-error-copy.ts, which loads `@omega/core`, so it is loaded
 * here only when a start fails. If omega's own files cannot be loaded, that import fails too: then this says so,
 * with the error's code and nothing else from it.
 */
export async function startupFailureText(
  error: unknown,
  load: () => Promise<Pick<typeof import("./turn-error-copy.js"), "formatTuiStartupException">> = () =>
    import("./turn-error-copy.js"),
): Promise<string> {
  try {
    return (await load()).formatTuiStartupException(error);
  } catch {
    const code =
      typeof error === "object" && error !== null && Object.hasOwn(error, "code")
        ? (error as { readonly code?: unknown }).code
        : undefined;
    return [
      "Startup failed: omega could not load its own files.",
      "Fix: start omega again; if it repeats, reinstall omega.",
      ...(typeof code === "string" && /^[A-Z0-9_]{1,64}$/u.test(code) ? [`details: ${code}`] : []),
      "[TUI-STARTUP-002]",
    ].join("\n");
  }
}

export { FAST_BOOT_ALLOWED_BOOL_FLAGS, FAST_BOOT_ALLOWED_VALUE_FLAGS, hasOnlyFastBootAllowedArgs } from "./fast-boot-start.js";

interface QueuedBootSubmit {
  readonly text: string;
  readonly options?: ComposerSubmitOptions;
}

interface FastBootSeed {
  readonly theme: TuiTheme;
  /** Its name, to draw it again when the terminal says its background after the first picture. */
  readonly themeName: string;
  readonly model: string;
  readonly backend?: string;
  readonly tipsEnabled: boolean;
  /** Nobody has sent a message from this home yet: the chat says what to type then, so this picture does too. */
  readonly firstStart: boolean;
  /** This version starts for the first time, on Windows: its virus scanner looks at each new file once, for a quarter of a minute and more. */
  readonly checksNewFiles: boolean;
  /** What is new since the last start, for the header. */
  readonly news: readonly string[];
  readonly show: StartShow;
  readonly moves: boolean;
  /** What the star is drawn with; nothing where the words stand alone. */
  readonly look: () => StartLook | undefined;
  readonly motionLevel: MotionLevel;
  readonly spinnerFrames: readonly string[];
  readonly workspaceRoot: string;
  readonly branch?: string;
  readonly fullscreen: boolean;
  readonly demo: boolean;
  readonly statusLabel: string;
  readonly hasCachedBackground: boolean;
}

/**
 * The branch by the `.git/HEAD` of the open folder itself, so that the header does not change when the chat takes over. For the first
 * picture no git is started, and nothing leads out of the folder: anywhere else the chat says the branch a moment later.
 */
function branchAtOnce(root: string): string | undefined {
  if (process.platform === "win32") return undefined;
  try {
    if (!lstatSync(path.join(root, ".git")).isDirectory()) return undefined;
    const head = path.join(root, ".git", "HEAD"), file = lstatSync(head);
    // A pipe or a link there would hold the first picture.
    if (!file.isFile() || file.size > 1_000) return undefined;
    return /^ref: refs\/heads\/([\w./@+#-]{1,200})\n?$/u.exec(readFileSync(head, "utf8"))?.[1];
  } catch {
    return undefined;
  }
}

/** The endpoint `addedEndpointChoice` picks when one was added and nothing is saved, for the first frame; with several it waits. */
function addedEndpointSeed(
  registry: Record<string, unknown> | undefined,
  env: NodeJS.ProcessEnv,
): { readonly backend: string; readonly model: string } | undefined {
  const providers = Object.entries((registry?.["providers"] ?? {}) as Record<string, unknown>);
  const [id, entry] = providers.length === 1 ? providers[0]! : [undefined, undefined];
  const { defaultModel, auth } = (entry ?? {}) as Record<string, unknown>;
  const keyName = (auth as { readonly env?: unknown } | undefined)?.env;
  if (id === undefined || typeof defaultModel !== "string") return undefined;
  if (typeof keyName === "string" && !env[keyName]?.trim()) return undefined;
  return { backend: id, model: defaultModel };
}

/** The palette for the background that the terminal said. */
function themeForAnswer(themeName: string): TuiTheme {
  const answer = answerFor(themeName);
  if (answer !== undefined) setAutoThemeBackground(answer.background, answer.colour);
  return resolveTuiTheme(themeName);
}

function readFastBootSeed(args: readonly string[], env: NodeJS.ProcessEnv): FastBootSeed {
  const demo = args.includes("--demo");
  const plain = args.includes("--plain");
  const workspaceRoot = path.resolve(ownFlagValue(args, "--workspace") ?? process.cwd());
  const omegaDir = resolveOmegaDir(env);

  const prefs = readJsonSafe(path.join(omegaDir, "tui-preferences.json"));
  const fullscreen = messageBoxAtBottom(args, demo ? undefined : prefs, process.stdout, env);
  const globalCfg = demo ? undefined : readJsonSafe(path.join(omegaDir, "config.json"));
  const connectCfg = demo ? undefined : readJsonSafe(path.join(omegaDir, "connect.json"));

  const noColor = detectColorCapability(env) === "mono" || plain;
  const savedThemeName =
    typeof prefs?.["theme"] === "string"
      ? prefs["theme"]
      : typeof globalCfg?.["theme"] === "string"
        ? globalCfg["theme"]
        : undefined;
  // The first picture is drawn for the same terminal as the chat that takes its place (entry.tsx), so no colour jumps.
  if (!demo) setAutoThemeBackground(backgroundWithoutAsking(env, prefs?.["backgrounds"]), undefined, backgroundWithoutAsking(env, undefined) === undefined);
  setTuiColourDepth(drawnColourDepth());
  const themeName = noColor ? "plain" : (savedThemeName ?? DEFAULT_TUI_THEME_NAME);
  const theme = resolveTuiTheme(themeName);

  const motionRaw = prefs?.["motion"];
  const motionLevel: MotionLevel =
    motionRaw === "off" || motionRaw === "reduced" || motionRaw === "full"
      ? motionRaw
      : DEFAULT_MOTION_LEVEL;
  const spinnerFrames = resolveSpinnerFrames(
    typeof prefs?.["indicator"] === "string" ? prefs["indicator"] : "dots",
  );

  const cfgFeatures =
    typeof globalCfg?.["features"] === "object" && globalCfg["features"] !== null
      ? (globalCfg["features"] as Record<string, unknown>)
      : undefined;
  const tipsEnabled =
    typeof prefs?.["tips"] === "boolean"
      ? prefs["tips"]
      : typeof cfgFeatures?.["tips"] === "boolean"
        ? cfgFeatures["tips"]
        : false;

  const saved = plainConfigChoice(globalCfg ?? {}); // empty for the demo, which reads no settings
  let backend = demo
    ? undefined
    : (ownFlagValue(args, "--backend") ??
      saved.backend);
  let model =
    ownFlagValue(args, "--model") ??
    saved.model ??
    "echo";

  if (!demo && backend === undefined && model === "echo" && connectCfg !== undefined) {
    const creds =
      typeof connectCfg["credentials"] === "object" && connectCfg["credentials"] !== null
        ? (connectCfg["credentials"] as Record<string, unknown>)
        : undefined;
    if (creds !== undefined) {
      const saved = CONNECT_VENDORS.filter((v) => creds[v] !== undefined && creds[v] !== null);
      const last = readJsonSafe(path.join(omegaDir, "chat-model-choice.json"))?.["lastVendor"];
      const firstVendor = saved.find((v) => v === last) ?? saved[0]; // the order `storedChatChoice` applies
      if (firstVendor !== undefined) {
        backend = firstVendor;
        model = DEFAULT_MODELS[firstVendor];
      }
    }
  }
  if (!demo && backend === undefined && model === "echo") {
    const endpoint = addedEndpointSeed(readJsonSafe(path.join(omegaDir, "models.json")), env);
    if (endpoint !== undefined) ({ backend, model } = endpoint);
  }

  const backgrounds =
    typeof prefs?.["backgrounds"] === "object" && prefs["backgrounds"] !== null
      ? (prefs["backgrounds"] as Record<string, unknown>)
      : undefined;
  const hasCachedBackground =
    demo ||
    plain ||
    noColor ||
    (savedThemeName !== undefined && savedThemeName !== "auto") ||
    (backgrounds !== undefined && Object.keys(backgrounds).length > 0);

  const branch = branchAtOnce(workspaceRoot);
  const firstStart = noMessageSentYet(omegaDir);
  const startedVersion = versionIn(prefs?.["startedVersion"]);
  return {
    theme,
    themeName,
    model,
    ...(branch === undefined ? {} : { branch }),
    ...(backend !== undefined ? { backend } : {}),
    tipsEnabled,
    firstStart,
    news: demo || firstStart ? [] : newLines(startedVersion, cliVersion()),
    show: showFor(startedVersion, cliVersion()),
    checksNewFiles: !demo && process.platform === "win32" && showFor(startedVersion, cliVersion()) === "arrives",
    moves: startMoves(env, motionLevel, process.stdout.isTTY === true),
    look: () => startLook({
      env, depth: tuiColourDepth(), skin: typeof prefs?.["skin"] === "string" ? prefs["skin"] : undefined, isTTY: process.stdout.isTTY === true,
      isPlain: plain || demo || fullscreen || (motionRaw === "off" && savedThemeName === "plain" && prefs?.["skin"] === "mono"),
    }),
    motionLevel,
    spinnerFrames,
    workspaceRoot,
    fullscreen,
    demo,
    statusLabel: demo ? "demo · ready" : "ready",
    hasCachedBackground,
  };
}

/** Leaving waits this long at the most for the terminal's answer about its background. */
const ANSWER_WAIT_MS = 500;

/** Optional runtime seams for deterministic unit tests of {@link tryRunFastChatTui}. */
export interface FastBootRuntimeHooks {
  readonly env?: NodeJS.ProcessEnv;
  readonly stdinIsTty?: boolean;
  /** What the arguments come to, when the caller has it already (cli-fast-dispatch.ts). */
  readonly start?: ChatStart;
  readonly markOwnsProcess?: () => void;
  readonly startUpdateNotice?: (
    args: readonly string[],
    workspaceRoot: string,
    env: NodeJS.ProcessEnv,
  ) => void;
  readonly renderBoot?: (args: readonly string[], seed: FastBootSeed) => Promise<number>;
  /** Ends the process, when somebody leaves the first screen. */
  readonly exit?: (code: number) => void;
}

/** What `chatCommand` can do with the first screen while it runs behind it. */
interface ChecksBehind {
  readonly say: (text: string) => void;
  readonly opens: (chat: { readonly title?: string } | undefined) => void;
  /** Settles when no answer of the terminal is on its way any more. */
  readonly settled: () => Promise<void>;
  /** Whether words stand in the box or wait to be sent. */
  readonly holdsWords: () => boolean;
}

/** From this time on the row above the box says how long the saved chat has been opening. */
const OPENING_TIMED_AFTER_S = 5;

/** `Opening your last chat: fix the login · 6s`, with the time since the start of the program. */
function OpeningRow({ words, theme }: { readonly words: string; readonly theme: TuiTheme }) {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setSeconds(Math.floor(performance.now() / 1000)), 1000);
    return () => clearInterval(timer);
  }, []);
  return (
    <Text color={theme.muted} wrap="truncate-end">
      {`  ${words}${seconds >= OPENING_TIMED_AFTER_S ? ` · ${seconds}s` : ""}`}
    </Text>
  );
}

function BootableChatRoot({
  args,
  checked,
  runChecks,
  seed,
  env,
  altScreen,
  onAppLoaded,
  onReadyBind,
  onAbortEarly,
  queuedRef,
}: {
  readonly args: readonly string[];
  readonly checked: CheckedStart | undefined;
  /** Runs `chatCommand` with all its checks. Settles with the chat, or with nothing when the start ended without one. */
  readonly runChecks: (screen: ChecksBehind) => Promise<PreparedChatTuiLaunch | undefined>;
  readonly seed: FastBootSeed;
  readonly env: NodeJS.ProcessEnv;
  readonly altScreen: boolean;
  /** The app's code is loaded; the first screen is still up. Runs again when a failed start is retried. */
  readonly onAppLoaded: (writeAboveScreen: (text: string) => void) => void;
  readonly onReadyBind: (prepared: PreparedChatTuiLaunch) => void;
  readonly onAbortEarly: () => void;
  /** What was sent on this screen and waits for the app; the exit line of an early end counts it. */
  readonly queuedRef: { current: readonly QueuedBootSubmit[] };
}) {
  useSignWidths();
  const [prepared, setPrepared] = useState<PreparedChatTuiLaunch | undefined>(undefined);
  const [hydrationFailure, setHydrationFailure] = useState<string | undefined>(undefined);
  const [hydrationAttempt, setHydrationAttempt] = useState(0);
  const [queued, setQueued] = useState<readonly QueuedBootSubmit[]>([]);
  const [ctrlCHint, setCtrlCHint] = useState(false);
  // The star comes with the second picture: the box does not wait for it, and the place beside the words is not empty while the chat loads.
  const [hasStar, setHasStar] = useState(false);
  const lastCtrlCRef = useRef(0);
  const composerDraft = useComposerDraft({ subscribeToPaint: false });
  /** What was pasted into this first box: the chat must not take it for typed. */
  const pastedRef = useRef<readonly string[]>([]);
  // While the chat loads, keys can wait so long that a message, its Enter and the next words come in one piece.
  const enterAgain = useEnterAgain();
  // The palette of this screen; an answer about the background that comes while it is up draws it again.
  const [theme, setTheme] = useState(seed.theme);
  useEffect(() => {
    if (prepared !== undefined) return;
    return askedBackground()?.onAnswer(() => setTheme(themeForAnswer(seed.themeName)));
  }, [prepared, seed.themeName]);
  const { stdout, write: writeAboveScreen, whenAnswered } = useStdout();
  const cols = stdout?.columns ?? 80;
  const rows = stdout?.rows ?? 24;
  // Loading holds the event loop: the words have to stand there before, and the seconds go on between the parts of the app (load-app.ts).
  const [loadsFor, setLoadsFor] = useState(0);
  useEffect(() => {
    if (prepared !== undefined || hydrationFailure !== undefined || seed.motionLevel === "off") return;
    const began = performance.now();
    const seconds = setInterval(() => setLoadsFor(Math.floor((performance.now() - began) / 1000)), 1000);
    return () => clearInterval(seconds);
  }, [prepared, hydrationFailure, hydrationAttempt, seed.motionLevel]);
  const cancelledRef = useRef(false);
  // The row above the box while a saved chat is opened, and whether a new chat begins because there is no such chat.
  const [opening, setOpening] = useState(checked?.opening);
  const [beginsNew, setBeginsNew] = useState(false);
  const checks = useRef<ChecksBehind>({
    say: writeAboveScreen,
    opens: (chat) => {
      if (chat === undefined) setBeginsNew(true);
      const title = plainNameText(chat?.title ?? "").trim();
      setOpening((words) => (chat === undefined ? undefined : title.length > 0 ? `${words}: ${title}` : words));
    },
    settled: () => new Promise(whenAnswered),
    holdsWords: () => queuedRef.current.length > 0 || composerDraft.hasNonWhitespace(),
  });

  useEffect(() => {
    let active = true;
    // Yield via setImmediate so Ink flushes Frame 0 to stdout BEFORE synchronous ESM module loading runs.
    const handle = setImmediate(() => {
      void (async () => {
        try {
          setHasStar(true);
          await starGoesOut(); // the code that loads next holds the event loop
          const { prepareChatTuiLaunch } = await loadChatApp();
          if (active && !cancelledRef.current) onAppLoaded(writeAboveScreen);
          await inputTurn();
          const result =
            checked !== undefined
              ? await runChecks(checks.current)
              : await prepareChatTuiLaunch(
                  args,
                  {},
                  {
                    alreadyInAltScreen: altScreen,
                    leftAltScreen: () => cancelledRef.current,
                    skipOsc11Probe: true,
                  },
                );
          if (result === undefined) return; // it ended without a chat, and has said why
          // Starting the session and drawing the app each hold the event loop; what was typed meanwhile is shown between them.
          await inputTurn();
          if (!active || cancelledRef.current) {
            result.disposeRejectionHandler();
            result.lifecycle.exitProcess(0);
            return;
          }
          onReadyBind(result);
          setHydrationFailure(undefined);
          setPrepared(result);
        } catch (error) {
          const text = await startupFailureText(error);
          if (!active || cancelledRef.current) return;
          setHydrationFailure(text);
        }
      })();
    });
    return () => {
      active = false;
      clearImmediate(handle);
    };
  }, [
    args,
    checked,
    runChecks,
    altScreen,
    env,
    hydrationAttempt,
    onAppLoaded,
    onReadyBind,
    onAbortEarly,
    seed,
    writeAboveScreen,
  ]);

  // The app's key handlers turn raw mode on before this screen lets go of it. In line mode, one Ctrl-C ends the process.
  const { setRawMode } = useStdin();
  const releaseRawMode = useRef<() => void>(undefined);
  useEffect(() => {
    let held = true;
    setRawMode(true);
    releaseRawMode.current = () => {
      if (held) setRawMode(false);
      held = false;
    };
    return releaseRawMode.current;
  }, [setRawMode]);
  useEffect(() => {
    if (prepared !== undefined) releaseRawMode.current?.();
  }, [prepared]);

  /** Ctrl-C on a draft clears the draft, and does not count as a first press. */
  const clearDraftOnCtrlC = (): boolean => {
    if (!composerDraft.hasNonWhitespace()) return false;
    composerDraft.clear();
    setCtrlCHint(false);
    lastCtrlCRef.current = 0;
    inputGuard.disarmCtrlCExit();
    return true;
  };
  const inputGuard = useTerminalInputGuard({
    isActive: prepared === undefined,
    exitWindowMs: 1500,
    takesText: () => hydrationFailure === undefined,
    onExit: () => {
      if (clearDraftOnCtrlC()) return;
      cancelledRef.current = true;
      onAbortEarly();
    },
  });

  useInput(
    (_input, key) => {
      if (key.ctrl && _input === "d" && !composerDraft.hasNonWhitespace()) {
        cancelledRef.current = true;
        onAbortEarly();
        return;
      }
      if (key.ctrl && _input === "c") {
        if (clearDraftOnCtrlC()) return;
        // Nothing is typed and nothing waits to be sent, so nothing can be lost: one press leaves.
        if (queuedRef.current.length === 0 && checked?.prompt === undefined) {
          cancelledRef.current = true;
          onAbortEarly();
          return;
        }
        lastCtrlCRef.current = Date.now();
        setCtrlCHint(true);
        return;
      }
      if (hydrationFailure !== undefined) {
        if (_input.toLowerCase() === "r") {
          setHydrationFailure(undefined);
          setHydrationAttempt((attempt) => attempt + 1);
        }
        return;
      }
    },
    { isActive: prepared === undefined },
  );

  if (prepared !== undefined) {
    const ChatAppComp = prepared.ChatAppComponent;
    const CrashBoundary = prepared.CrashBoundaryComponent;
    const inBox = composerDraft.read();
    // The chat that was asked for is not there. What was written for it goes to nobody else: it stands in the box again.
    const draftAtSwap = beginsNew
      ? [...queuedRef.current.map(({ text }) => text), inBox].filter((text) => text.length > 0).join("\n")
      : inBox;
    const cursorAtSwap = beginsNew ? undefined : composerDraft.cursorIn(draftAtSwap);
    const submitsAtSwap = [
      ...(prepared.appProps.initialSubmits ?? []),
      ...(beginsNew ? [] : queuedRef.current),
    ];
    return (
      <CrashBoundary onCrash={prepared.exitOnCrash}>
        <ChatAppComp
          {...prepared.appProps}
          {...(answerFor(seed.themeName) !== undefined ? { theme: resolveTuiTheme(DEFAULT_TUI_THEME_NAME) } : {})}
          {...(checked?.opening === undefined && checked?.prompt === undefined ? {} : { show: undefined })}
          keysWereTaken
          linesKept={enterAgain.said === "lines" || (beginsNew && queuedRef.current.length > 0)}
          {...(draftAtSwap.length > 0 ? { initialDraft: draftAtSwap } : {})}
          {...(cursorAtSwap !== undefined ? { initialCursor: cursorAtSwap } : {})}
          {...(submitsAtSwap.length > 0 ? { initialSubmits: submitsAtSwap } : {})}
          {...(pastedRef.current.length > 0 ? { initialPasted: pastedRef.current } : {})}
          {...(lastCtrlCRef.current > 0 ? { firstCtrlCAt: lastCtrlCRef.current } : {})}
        />
      </CrashBoundary>
    );
  }

  const look = seed.look();
  const waiting = [...(checked?.prompt !== undefined ? [{ text: plainNameText(checked.prompt) }] : []), ...queued];
  return (
    <Box flexDirection="column" {...(seed.fullscreen ? { height: Math.max(8, rows) } : {})}>
      <Branding
        theme={theme}
        safetyComes
        cwd={seed.workspaceRoot}
        news={seed.news}
        {...(look === undefined || checked?.opening !== undefined || checked?.prompt !== undefined ? {} : {
          picture: { look, show: seed.show, phase: !hasStar ? "comes" : seed.show === "arrives" && seed.moves ? "waits" : "rests", version: cliVersion(), rows },
        })}
        {...(seed.branch === undefined ? {} : { branch: seed.branch })}
        columns={cols}
      />
      <Box flexDirection="column" flexShrink={0}>
        {hydrationFailure !== undefined ? (
          <Box flexDirection="column" paddingLeft={1}>
            <Text>{hydrationFailure}</Text>
            <Text color={theme.warn}>Press R to try again, or Ctrl-C to exit.</Text>
          </Box>
        ) : (
          <>
            {waiting.length > 0 ? (
              <Box flexDirection="column" paddingLeft={1}>
                {waiting.slice(0, 4).map((q, i) => (
                  <Text key={i} color={theme.muted}>{`⏳ ${i + 1}. ${q.text}`}</Text>
                ))}
              </Box>
            ) : null}
            {opening !== undefined ? <OpeningRow words={opening} theme={theme} /> : queued.length === 0 && rows >= 16 ? <StartGap theme={theme} isFirst={seed.firstStart} mayHaveLastChat={!seed.demo && checked?.prompt === undefined} /> : null}
            <Composer
          theme={theme}
          draftStore={composerDraft}
          uncontrolledDraft
          value=""
          onChange={(next) => {
            composerDraft.edit(next);
          }}
          onSubmit={(text, options) => {
            const trimmed = text.trim();
            if (trimmed.length === 0) return;
            const nextList = [
              ...queuedRef.current,
              { text: trimmed, ...(options !== undefined ? { options } : {}) },
            ];
            queuedRef.current = nextList;
            setQueued(nextList);
            composerDraft.clear();
          }}
          onLinesKept={enterAgain.stay}
          onPasted={(text) => {
            pastedRef.current = [...pastedRef.current, text];
          }}
          busy={false}
          columns={cols}
          placeholder={seed.firstStart && !seed.demo ? ASKS_WHAT_TO_DO + HOW_TO_LEAVE : ASKS_WHAT_TO_DO}
        />
        <EnterAgainLine theme={theme} enterAgain={enterAgain} draftStore={composerDraft} />
        {ctrlCHint ? <Text color={theme.warn}>{"Ctrl+C again leaves"}</Text> : null}
        {/* Same place and rule as the App's tip: above the status bar, hidden while the draft holds text. */}
        <TipsBar
          theme={theme}
          visible={seed.tipsEnabled && rows > 12}
          draftStore={composerDraft}
          turnCount={0}
          motion={seed.motionLevel}
          columns={cols}
        />
        {/* A saved chat goes on with its own model, which is not known yet. */}
        {opening !== undefined ? <Text> </Text> : <StatusBar
          theme={theme}
          status={{
            model: seed.model,
            workspacePath: seed.workspaceRoot,
            ...(seed.branch === undefined ? {} : { branch: seed.branch }),
            ...(seed.backend !== undefined
              ? { backend: seed.backend }
              : { keylessFallback: !seed.demo }),
            sandbox: true,
            turn: 0,
            inputTokens: 0,
            outputTokens: 0,
            costUsd: 0,
            costPriced: false,
            bgTasks: 0,
            busy: false,
            statusLabel: seed.statusLabel,
            ...(seed.demo ? {} : { start: { loadsFor, checksNewFiles: seed.checksNewFiles } }),
          }}
          columns={cols}
          rows={rows}
          frames={seed.spinnerFrames}
          motion={seed.motionLevel}
        />}
          </>
        )}
      </Box>
    </Box>
  );
}

/** Until the star stands on the terminal: at once where there is none, and never longer than this on a machine that has no time. */
const LONGEST_WAIT_FOR_STAR_MS = 400;
async function starGoesOut(): Promise<void> {
  const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
  const until = performance.now() + LONGEST_WAIT_FOR_STAR_MS;
  while (starOnScreen() === "comes" && performance.now() < until) await pause(5);
  if (starOnScreen() !== "none") await pause(40); // Ink holds a picture back for a thirtieth of a second
}

/**
 * Fast-boot interactive TTY `omega chat`: paints Frame 0 (~350ms, zero `@omega/core`) with a live
 * `<Composer>` accepting keystrokes while `@omega/core` & the backend controller hydrate in the background.
 * Returns `true` when handled (setting `process.exitCode`), or `false` to fall back to `cli-main.js`.
 */
export async function tryRunFastChatTui(
  typedArgs: readonly string[],
  hooks?: FastBootRuntimeHooks,
): Promise<boolean> {
  const env = hooks?.env ?? process.env;
  const start = hooks?.start ?? await chatStart(typedArgs, env, hooks?.stdinIsTty);
  if (start.kind !== "screen") return start.kind === "refused";
  const expandedArgs = start.args;
  const { checked } = start;

  const workspaceNote = checked === undefined ? openChatWorkspace(expandedArgs) : undefined; // else `chatCommand` does it
  if (workspaceNote !== undefined) {
    stopStartupProgress(); // or the note lands on the end of its line
    process.stderr.write(workspaceNote);
  }

  // The fast path IS the bin: claim process ownership so `/cd` relaunch and `omega sessions --live`
  // behave identically to `chatCommand`, and kick off the non-blocking update check.
  (hooks?.markOwnsProcess ?? markBinOwnsProcess)();

  await configureInstalledThemes(env);
  inkCountsWideSigns();
  if (process.platform === "win32") {
    const terminal = nodeTerminalBackgroundIo();
    const isPlain = expandedArgs.includes("--demo") || expandedArgs.includes("--plain");
    if (startAsksWidths({ env, isTTY: terminal.isTTY, isPlain })) await queryTerminalBackground(askingWidthsToo(terminal, true));
  }
  let seed = readFastBootSeed(expandedArgs, env);
  const question = askedBackground(); // cli-fast-dispatch.ts asked before it loaded this file
  if (question !== undefined) {
    await inputTurn(); // reads what has come by now; the start waits for nothing else
    seed = { ...seed, theme: themeForAnswer(seed.themeName) };
    question.handOver(); // Ink reads the keyboard from here on
  }
  if (hooks?.startUpdateNotice !== undefined) {
    hooks.startUpdateNotice(expandedArgs, seed.workspaceRoot, env);
  }
  // The default notice starts once the app's code is loaded (onAppLoaded below): its import() loads most of
  // `@omega/core` in one go, which would keep the first screen from showing what is typed.
  if (hooks?.renderBoot !== undefined) {
    process.exitCode = await hooks.renderBoot(expandedArgs, seed);
    return true;
  }
  const out = process.stdout;
  const altScreen = seed.fullscreen && out.isTTY === true;
  if (altScreen) {
    out.write("\x1b[?1049h\x1b[H");
  }

  stopStartupProgress();
  showTypingBehindScreen();
  // From the first picture on the box tells a paste from typing. The app keeps the marks on, and they end with the process.
  holdPasteMarks(out);
  let preparedRef: PreparedChatTuiLaunch | undefined;
  let unmountInstance: (() => void) | undefined;
  let abortedEarly = false;
  let noticeStarted = hooks?.startUpdateNotice !== undefined || checked !== undefined; // `chatCommand` has its own

  const queuedRef: { current: readonly QueuedBootSubmit[] } = { current: [] };
  // Everything is written here, at once: after a signal, Ink's own handler ends the process before the code below runs.
  const abortEarly = (): void => {
    if (abortedEarly) return;
    abortedEarly = true;
    unmountInstance?.();
    try {
      if (altScreen) out.write("\x1b[?1049l");
      out.write(waitingInputNotSent(queuedRef.current.map((item) => item.text)).join(""));
    } catch {
      /* ignore */
    }
  };

  // The rest of the chat still loads. Nobody waits for that: the shell is back at once.
  let isLeaving = false;
  const leave = (code = 0): void => {
    const until = performance.now() + ANSWER_WAIT_MS;
    const go = (): void => {
      if (!isLeaving) return; // a second press did not wait
      isLeaving = false;
      abortEarly();
      (hooks?.exit ?? ((status: number) => process.exit(status)))(code);
    };
    // Over a slow line the terminal's answer about its background can still be on its way. The shell would get it as typed text.
    const wait = (): void => {
      if (askedBackground()?.isOut() === true && performance.now() < until) setTimeout(wait, 10);
      else go();
    };
    const isSecond = isLeaving;
    isLeaving = true;
    if (isSecond) go();
    else wait();
  };

  let endChat: (code: number) => void = () => {};
  const chatEnded = new Promise<number>((resolve) => {
    endChat = resolve;
  });
  const runChecks = async (screen: ChecksBehind): Promise<PreparedChatTuiLaunch | undefined> => {
    // The last picture stays when words stand in it, so that they can be copied. An empty box goes.
    const takeAway = (): void => {
      clearFirstScreen();
      if (!abortedEarly && !screen.holdsWords()) clear();
    };
    const { chatCommand } = await import("../../chat-command.js");
    return await new Promise((resolve, reject) => {
      let isShown = false;
      standFirstScreen({
        say: (text) => screen.say(text.endsWith("\n") ? text : `${text}\n`),
        opens: screen.opens,
        leave: async () => {
          await screen.settled();
          takeAway();
          abortEarly();
        },
        hooks: {
          alreadyInAltScreen: altScreen,
          leftAltScreen: () => abortedEarly,
          skipOsc11Probe: true,
        },
        show: (prepared) => {
          isShown = true;
          clearFirstScreen();
          resolve(prepared);
          return chatEnded;
        },
      });
      chatCommand(expandedArgs).then(
        async (code) => {
          if (isShown) return;
          await screen.settled(); // or the shell would get the answers that are still on their way
          takeAway();
          leave(code);
          resolve(undefined);
        },
        (error: unknown) => {
          clearFirstScreen();
          reject(error);
        },
      );
    });
  };

  const onSig = (): void => {
    if (preparedRef !== undefined) {
      preparedRef.lifecycle.exitProcess(0);
      return;
    }
    abortEarly();
  };
  process.once("SIGINT", onSig);
  process.once("SIGTERM", onSig);

  const { waitUntilExit, unmount, clear } = render(
    createElement(BootableChatRoot, {
      args: expandedArgs,
      checked,
      runChecks,
      seed,
      env,
      altScreen,
      onAppLoaded: (writeAboveScreen) => {
        if (noticeStarted) return;
        noticeStarted = true;
        void maybeShowChatUpdateNotice(
          expandedArgs,
          { workspace: seed.workspaceRoot, env },
          writeAboveScreen,
        );
      },
      onReadyBind: (prep) => {
        preparedRef = prep;
        prep.bindUnmount(unmount);
        prep.openTerminalTitle();
      },
      onAbortEarly: leave,
      queuedRef,
    }),
    { exitOnCtrlC: false },
  );
  unmountInstance = unmount;
  // This start never passes through cli-main, which reports an uncaught error for every other command. The sender
  // comes with the chat's own code, which needs it anyway, as soon as the core is there (load-app.ts): on its own it would bring the core
  // in one piece, and no letter that is typed meanwhile would be shown until it is there.
  let crashSender: typeof import("../../telemetry/index.js") | undefined;
  installCrashHook({ subcommand: "chat", surface: "cli", start: "fast", version: cliVersion(), workspaceRoot: seed.workspaceRoot, sender: () => crashSender });
  void crashReporter.then((loaded) => {
    crashSender = loaded;
  });

  let exitCode = 0;
  try {
    await waitUntilExit();
  } catch {
    exitCode = 1;
  } finally {
    process.removeListener("SIGINT", onSig);
    process.removeListener("SIGTERM", onSig);
    if (preparedRef !== undefined) {
      preparedRef.disposeRejectionHandler();
      preparedRef.lifecycle.exitProcess(exitCode);
      endChat(exitCode);
    }
  }
  process.exitCode = exitCode;
  return true;
}

// Imported last (hoisted) so the lines above keep their numbers.
import { waitingInputNotSent } from "./exit-epilogue.js";
import { plainConfigChoice } from "../config-model-choice.js";
import { holdPasteMarks } from "../../terminal-paste-marks.js";
import { EnterAgainLine, useEnterAgain } from "./components/enter-again.js";
import { plainNameText } from "../terminal-text-sanitizer.js";
import { clearFirstScreen, standFirstScreen } from "../first-screen.js";
import { newLines, noMessageSentYet } from "./whats-new.js";
import { showFor, startLook, startMoves, type StartLook, type StartShow } from "./start-picture.js";
import { starOnScreen } from "./components/StartStar.js"; import { tuiColourDepth } from "./theme.js";
