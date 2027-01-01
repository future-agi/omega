import { messageBoxAtBottom } from "./message-box.js";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs"; import { constants } from "node:os";
import path from "node:path";
import { createElement, startTransition, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Box, render, Text, useInput, useStdin, useStdout } from "ink";
import { markBinOwnsProcess } from "../../bin-process.js";
import { stopStartupProgress } from "../../startup-progress.js"; import { showTypingBehindScreen } from "../../typing-held.js";
import { maybeShowChatUpdateNotice } from "../../chat-command/update-notice.js";
import { connectHomeDir } from "../../connect/store.js"; import { CONNECT_VENDORS, DEFAULT_MODELS } from "../../connect/vendor-metadata.js";
import { type ChatStart, type CheckedStart, chatStart, hasManagedSettingsPresent, ownFlagValue, readJsonSafe, resolveOmegaDir } from "./fast-boot-start.js"; import { longLoadWords } from "./bottom-rows.js";
import { useComposerDraft } from "./composer-draft.js";
import { ASKS_WHAT_TO_DO, Branding, cardFitsBeside, chatsAtStart, CardGap, FIRST_ON_PAGE, HOW_TO_LEAVE, StartGap } from "./components/Branding.js";
import { keptMessages } from "./box-words.js";
import { Composer, type ComposerSubmitOptions } from "./components/Composer.js";
import { TipsBar } from "./components/TipsBar.js";
import { modelOnScreen, StatusBar } from "./components/StatusBar.js"; import { cardPlace, mayHaveChats } from "./last-chats-card.js";
import { DEFAULT_MOTION_LEVEL, type MotionLevel } from "./motion.js";
import {
  DEFAULT_TUI_THEME_NAME,
  detectColorCapability,
  resolveSpinnerFrames,
  rolesOf,
  resolveTuiTheme, setAutoThemeBackground, setTuiColourDepth, withGround,
  type TuiTheme,
} from "./theme.js";
import { writeTtyControlSequence } from "./terminal-input.js";
import { pageHasFrames, wordMargins } from "./page.js";
import { enterScreen, groundBackAfterCrash, leaveScreen, lookIsOn, wearGround } from "./own-ground.js";
import { guardScreen, setTerminalGuard, TERMINAL_RESTORE } from "./terminal-guard.js";
import { configureInstalledThemes } from "./themes.js"; import { drawnColourDepth, hearWindow } from "./drawn-colour-depth.js"; import { hearOutTerminal, LAST_ANSWERS_MS } from "./late-answers.js"; import { backgroundWithoutAsking, nodeTerminalBackgroundIo, queryTerminalBackground } from "./terminal-background.js"; import { askedBackground } from "./background-question.js"; import { inkCountsWideSigns, useSignWidths } from "./ink-widths.js"; import { askingWidthsToo, startAsksWidths } from "./sign-widths.js";
import { cliVersion, versionIn } from "../../cli-version.js";
import { installCrashHook } from "../../telemetry/crash-hook.js";
import type { PreparedChatTuiLaunch } from "./entry.js";
import { useTerminalInputGuard } from "./use-terminal-input-guard.js";
import { crashReporter, inputTurn, loadChatApp } from "./load-app.js";
import { openChatWorkspace } from "../workspace-root.js";

/**
 * Text for a failed start. The wording lives in turn-error-copy.ts, which loads `@omega/core`, so it is loaded
 * here only when a start fails. If omega's own files cannot be loaded, that import fails too: then this says so,
 * with the error's code, the name of a missing file without its folders, and nothing else from it.
 */
/** The chat stands and takes keys by then, and a first message has rarely been sent. */
const CERTIFICATE_LOOK_MS = 1_500;

/**
 * Looks, beside the chat, whether this computer trusts the certificate of the chosen provider, and says it when not. The start
 * waits for nothing of it, nor does the end of the program, and nothing else that goes wrong here is said: the first message says that better.
 */
export function tellUntrustedCertificate(
  provider: string | undefined,
  env: NodeJS.ProcessEnv,
  say: (text: string) => void,
  load: () => Promise<Pick<typeof import("../local-diagnostics.js"), "addressOfProvider" | "certificateProblemAt">> = () => import("../local-diagnostics.js"),
): void {
  if (provider === undefined || ["", "echo", "managed", "claude-code"].includes(provider)) return;
  setTimeout(() => {
    void (async () => {
      const { addressOfProvider, certificateProblemAt } = await load();
      const address = await addressOfProvider(provider, env);
      const found = address === undefined ? undefined : await certificateProblemAt(address, { env });
      if (found !== undefined) say((await import("../auth-error-hint.js")).untrustedCertificateNotice(found.host, found.problem));
    })().catch(() => undefined);
  }, CERTIFICATE_LOOK_MS).unref();
}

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
    const message = error instanceof Error ? error.message : String(error);
    const isMissing =
      code === "ERR_MODULE_NOT_FOUND" || /Cannot find (?:module|package)/iu.test(message);
    // Up to the quote that ends the path: the name of a folder may hold spaces and quotes, and no part of it is shown.
    const missing = /Cannot find (?:module|package) (['"])(.+?)\1(?= imported from |$)/imu
      .exec(message)?.[2]
      ?.split(/[\\/]/u)
      .at(-1)
      ?.split(/[?#]/u)[0];
    const name =
      missing !== undefined && /^[A-Za-z0-9._-]{1,128}$/u.test(missing) ? missing : undefined;
    return [
      `Startup failed: omega could not load its own files${name === undefined ? "" : `: ${name} is missing`}.`,
      isMissing
        ? "Fix: run `omega update` to replace the installed files, or reinstall omega, then start again."
        : "Fix: start omega again; if it repeats, reinstall omega.",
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
  /** The level of the person's last chat here, when this one starts with it. */
  readonly level: string | undefined;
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
  /** Chats were kept in this folder before. */
  readonly hadChats: boolean;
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

/** After a hard end while the rest of the chat still loads, the shell has its window as it was. The chat takes this guard over. */
const guardFirstScreen = (): void => guardScreen(groundBackAfterCrash() + TERMINAL_RESTORE);

/** The palette for the background that the terminal said, and the ground of the look where the terminal has shown that it takes it. */
function themeForAnswer({ themeName, fullscreen }: Pick<FastBootSeed, "themeName" | "fullscreen">): TuiTheme {
  hearWindow(themeName);
  const theme = withGround(resolveTuiTheme(themeName), themeName, fullscreen);
  pageHasFrames(!rolesOf(theme).hasSurfaces);
  const change = lookIsOn(themeName) + wearGround(theme.ground);
  if (change !== "") writeTtyControlSequence(process.stdout, change);
  return theme;
}

/** `permissionMode` as the chat reads it: the project's own before the person's, under `chat` or at the top of the file. */
function levelOfSettings(workspaceRoot: string, own: Record<string, unknown> | undefined): unknown {
  const [project, person] = [readJsonSafe(path.join(workspaceRoot, ".omega", "chat.config.json")), own].map((file) => ((file?.["chat"] ?? file) as Record<string, unknown> | undefined)?.["permissionMode"]);
  return project ?? person;
}

async function readFastBootSeed(args: readonly string[], env: NodeJS.ProcessEnv): Promise<FastBootSeed> {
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
  pageHasFrames(!rolesOf(theme).hasSurfaces);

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
    // What reads it brings the rules about folders along, so it is loaded only where a level was kept.
    level: demo || !existsSync(path.join(connectHomeDir(env), "kept-levels.json")) ? undefined : (await import("../kept-level.js")).keptLevelAtOnce({ workspaceRoot, env }, { args, inSettings: levelOfSettings(workspaceRoot, globalCfg), hasCompanyRules: hasManagedSettingsPresent(env) }),
    news: demo || firstStart ? [] : newLines(startedVersion, cliVersion()),
    show: showFor(startedVersion, cliVersion()),
    checksNewFiles: !demo && process.platform === "win32" && showFor(startedVersion, cliVersion()) === "arrives",
    moves: startMoves(env, motionLevel, process.stdout.isTTY === true),
    look: () => startLook({
      env, depth: tuiColourDepth(), skin: typeof prefs?.["skin"] === "string" ? prefs["skin"] : undefined, isTTY: process.stdout.isTTY === true,
      isPlain: plain || demo || (motionRaw === "off" && savedThemeName === "plain" && prefs?.["skin"] === "mono"),
    }),
    motionLevel,
    spinnerFrames,
    workspaceRoot,
    hadChats: !demo && !firstStart && mayHaveChats(workspaceRoot),
    fullscreen,
    demo,
    statusLabel: demo ? "demo · ready" : "ready",
    hasCachedBackground,
  };
}

/**
 * The question about the folder, where the chat behind this screen will ask it. A folder with an answer costs one look into the file of the
 * answers, and nothing is loaded for it.
 */
async function folderQuestion(seed: FastBootSeed, env: NodeJS.ProcessEnv): Promise<FolderQuestion | undefined> {
  if (seed.demo) return undefined;
  try {
    const answers = readFileSync(path.join(resolveOmegaDir(env), "directory-trust", "decisions.json")); // MBs after some months: searched as it is
    if (answers.includes(JSON.stringify(realpathSync(seed.workspaceRoot)))) return undefined;
  } catch {
    // no answer was ever saved
  }
  const { columns = 80, rows = 24 } = process.stdout;
  if (process.stdout.isTTY !== true || process.stdin.isTTY !== true) return undefined; // nobody is asked, and nothing is loaded for it
  for (const load of PACKED_QUESTION)
    if (typeof load === "function") {
      await load();
      await loopTurn();
    }
  const { FolderQuestionFirst, folderToAskAbout, isAnswerKept } = await import("./folder-question-first.js");
  const directory = folderToAskAbout(seed.workspaceRoot, env, { isTTY: true, columns, rows, isOwnScreen: seed.fullscreen });
  return directory === undefined ? undefined : { directory, isKept: isAnswerKept(seed.workspaceRoot, env), Question: FolderQuestionFirst };
}

/** In the installed program: the files that the question needs in portions, which bundle.mjs writes in place of these words (bundle-chat-parts.mjs). */
const PACKED_QUESTION: readonly (string | (() => Promise<unknown>))[] = ["omega-packed-question"];

interface FolderQuestion {
  readonly directory: string;
  /** False where the earlier answers cannot be read: then this one counts for this chat only. */
  readonly isKept: boolean;
  readonly Question: typeof import("./folder-question-first.js").FolderQuestionFirst;
}

/** Leaving waits this long at the most for the terminal's answers. */
const ANSWER_WAIT_MS = LAST_ANSWERS_MS;
/** And this long for the code that knows what a key is, when one could stand in the words that are kept. */
const KEYS_WAIT_MS = 3_000;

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
  const { stdout } = useStdout();
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setSeconds(Math.floor(performance.now() / 1000)), 1000);
    return () => clearInterval(timer);
  }, []);
  return (
    <Box {...wordMargins(stdout?.columns ?? 80)}>
      <Text color={theme.muted} wrap="truncate-end">
        {`${words}${seconds >= OPENING_TIMED_AFTER_S ? ` · ${seconds}s` : ""}`}
      </Text>
    </Box>
  );
}

function BootableChatRoot({
  args,
  checked,
  runChecks,
  seed,
  asked,
  env,
  altScreen,
  onAppLoaded,
  onReadyBind,
  onAbortEarly,
  queuedRef,
  kept,
}: {
  readonly args: readonly string[];
  readonly checked: CheckedStart | undefined;
  /** Runs `chatCommand` with all its checks. Settles with the chat, or with nothing when the start ended without one. */
  readonly runChecks: (screen: ChecksBehind) => Promise<PreparedChatTuiLaunch | undefined>;
  readonly seed: FastBootSeed;
  /** The question about the folder stands here in place of the box until it has an answer or the chat takes it over. */
  readonly asked: FolderQuestion | undefined;
  readonly env: NodeJS.ProcessEnv;
  readonly altScreen: boolean;
  /** The app's code is loaded; the first screen is still up. Runs again when a failed start is retried. */
  readonly onAppLoaded: (writeAboveScreen: (text: string) => void, isFailed?: boolean) => void;
  readonly onReadyBind: (prepared: PreparedChatTuiLaunch) => void;
  readonly onAbortEarly: (code?: number) => void;
  /** What was sent on this screen and waits for the app. */
  readonly queuedRef: { current: readonly QueuedBootSubmit[] };
  /** What was typed at the last start in this folder and not sent: it stands in the box. */
  readonly kept: string | undefined;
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
  const composerDraft = useComposerDraft({ subscribeToPaint: false, ...(kept === undefined ? {} : { initialText: kept }) });
  /** What was pasted into this first box: the chat must not take it for typed. */
  const pastedRef = useRef<readonly string[]>([]);
  // While the chat loads, keys can wait so long that a message, its Enter and the next words come in one piece.
  const enterAgain = useEnterAgain(kept !== undefined);
  const [keptWords] = useState(() => (kept === undefined ? undefined : keptInBox(kept)));
  // The palette of this screen; an answer about the background that comes while it is up draws it again.
  const [theme, setTheme] = useState(seed.theme);
  // It hangs on what the terminal says of its colours, which gives another theme, and of the widths of its signs.
  const lookNow = useMemo(() => seed.look(), [seed, theme, widthVersion()]);
  useEffect(() => {
    if (prepared !== undefined) return;
    return askedBackground()?.onAnswer(() => {
      setTheme(themeForAnswer(seed));
      if (altScreen) guardFirstScreen();
    });
  }, [altScreen, prepared, seed]);
  const { stdout, write: writeAboveScreen, whenAnswered, paintPending } = useStdout();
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
  const typedInBox = (): string => expandPastePlaceholders(composerDraft.read(), composerDraft.pastes()).text;
  // Until the chat has the box, an end of the program takes the words from here.
  useEffect(() => {
    if (seed.demo) return;
    wordsAreIn(() => ({
      folder: seed.workspaceRoot,
      texts: [
        ...queuedRef.current.filter((item) => !isCommand(item)).map(({ text }) => text),
        ...[clearedJustNow(), typedInBox()].filter((text) => !isCommand({ text })),
      ],
    }));
  }, []);
  /** Nobody waits for the rest of the chat: it is not needed any more. */
  const leaveNow = (): void => {
    cancelledRef.current = true;
    onAbortEarly(hydrationFailure === undefined ? 0 : 1);
  };
  /** Whether something that was sent on this screen, or with the command, still waits for the chat. */
  const isSomethingWaiting = (): boolean => queuedRef.current.length > 0 || checked?.prompt !== undefined;
  // `/exit`: one more picture is drawn before the end, without the box, as in the chat that comes. It stays in the terminal.
  const [isLastPicture, setIsLastPicture] = useState(false);
  useLayoutEffect(() => {
    if (isLastPicture) queueMicrotask(leaveNow);
  }, [isLastPicture]);
  // The row above the box while a saved chat is opened, and whether a new chat begins because there is no such chat.
  const [isAsking, setAsking] = useState(asked !== undefined);
  /** The question needs the rows of the star, as in the chat behind this screen: its place is dark meanwhile. */
  const starIsAway = asked !== undefined && isAsking && seed.fullscreen && !hasRoomForQuestion(starSize(seed.show, cols, rows, true), cols, rows);
  const folderBegun = useRef<FolderBegun>({ since: Date.now(), keys: NO_KEY_YET });
  const answerFolder = (choice: TrustPromptChoice): void => {
    folderBegun.current = { ...folderBegun.current, choice };
    setAsking(false);
  };
  const [, setFolderRead] = useState(false);
  /** What a yes means stands on the first screen as soon as it is known: the chat behind it needs no time of its own for that. */
  const readFolderSoon = async (): Promise<void> => {
    if (asked === undefined || folderBegun.current.choice !== undefined || cancelledRef.current) return;
    try {
      const { readFolder } = await import("./use-directory-trust-inventory.js");
      await inputTurn();
      const reading = readFolder(asked.directory, env).then((read) => {
        folderBegun.current = { ...folderBegun.current, read };
        setFolderRead(true);
        return pause(PICTURE_MS);
      });
      await Promise.race([reading, pause(LONGEST_READ_MS)]);
    } catch {
      // then the chat reads it, and says what is wrong
    }
  };
  /**
   * Keys wait while the app is drawn, and nobody knows then when they were pressed. So the first screen stays for a moment longer where the
   * words about a yes have been read by then: what is pressed after that counts, also while the app is drawn.
   */
  const yesCounts = async (): Promise<void> => {
    const { stood, choice } = folderBegun.current;
    if (stood === undefined || stood.isRead || choice !== undefined) return;
    const left = START_READABLE_MS + KEYS_TAKEN_MS - (Date.now() - stood.since);
    if (left <= LONGEST_STAY_MS) await pause(Math.max(left, KEYS_TAKEN_MS));
  };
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
          await starGoesOut(starIsAway, paintPending); // the code that loads next holds the event loop
          const { prepareChatTuiLaunch } = await loadChatApp(asked === undefined ? undefined : readFolderSoon).catch((error: unknown) => cannotLoad(error, () => onAppLoaded(writeAboveScreen, true)));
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
                    framePainted: true,
                    leftAltScreen: () => cancelledRef.current,
                    skipOsc11Probe: true,
                    typedArgs: args,
                  },
                );
          if (result === undefined) return; // it ended without a chat, and has said why
          // Starting the session and drawing the app each hold the event loop; what was typed meanwhile is shown between them.
          await inputTurn();
          await yesCounts();
          if (!active || cancelledRef.current) {
            result.disposeRejectionHandler();
            result.lifecycle.exitProcess(0);
            return;
          }
          onReadyBind(result);
          setHydrationFailure(undefined);
          // Drawing the app for the first time is 60 ms of work. As a transition it is done in slices, and a key is read between two of
          // them. A letter begins it anew, with what stands in the box by then: for somebody who goes on typing it is drawn at once in the end.
          startTransition(() => setPrepared(result));
          setTimeout(() => setPrepared(result), LONGEST_IN_SLICES_MS);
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
  const { setRawMode, internal_eventEmitter: emitter } = useStdin();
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
    wasCleared(typedInBox());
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
    isAsked: () => isAsking,
    // While the chat loads, Esc and what is typed behind it wait for the same read. In this box Alt moves by words and does nothing else,
    // and at the question an Esc with a digit is no answer, as in the chat.
    metaChordIsLive: (ch) => (isAsking ? /\d/u.test(ch) : /[bf]/u.test(ch) && composerDraft.read() !== ""),
    onExit: () => {
      if (clearDraftOnCtrlC()) return;
      leaveNow();
    },
  });

  useInput(
    (_input, key) => {
      if (key.ctrl && _input === "d" && !composerDraft.hasNonWhitespace()) {
        leaveNow();
        return;
      }
      if (key.ctrl && _input === "c") {
        if (clearDraftOnCtrlC()) return;
        // Nothing is typed and nothing waits to be sent, so nothing can be lost: one press leaves.
        if (!isSomethingWaiting()) {
          leaveNow();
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
          {...(askedBackground()?.answer() !== undefined ? { theme: resolveTuiTheme(DEFAULT_TUI_THEME_NAME) } : {})}
          {...(checked?.opening === undefined && checked?.prompt === undefined ? {} : { show: undefined })}
          keysWereTaken
          {...(asked === undefined ? {} : { folderBegun: folderBegun.current })}
          linesKept={enterAgain.said !== undefined || (beginsNew && queuedRef.current.length > 0)}
          {...(draftAtSwap.length > 0 ? { initialDraft: draftAtSwap } : {})}
          {...(keptWords !== undefined && hasKeptWords(keptWords, draftAtSwap) ? { keptDraft: keptWords } : {})}
          {...(cursorAtSwap !== undefined ? { initialCursor: cursorAtSwap } : {})}
          {...(submitsAtSwap.length > 0 ? { initialSubmits: submitsAtSwap } : {})}
          {...(pastedRef.current.length > 0 ? { initialPasted: pastedRef.current } : {})}
          {...(lastCtrlCRef.current > 0 ? { firstCtrlCAt: lastCtrlCRef.current } : {})}
        />
      </CrashBoundary>
    );
  }

  const sendWords = (text: string, options?: ComposerSubmitOptions): void => {
    const trimmed = text.trim();
    if (trimmed.length === 0) return;
    const nextList = [
      ...queuedRef.current,
      { text: trimmed, ...(options !== undefined ? { options } : {}) },
    ];
    queuedRef.current = nextList;
    setQueued(nextList);
    composerDraft.clear();
  };
  const holdsKeptWords = (draft: string): boolean => {
    const isHeld = isTooEarly(keptWords, draft, emitter === undefined ? undefined : keyRuns(emitter).sinceSame);
    if (isHeld) enterAgain.say("wait");
    return isHeld;
  };
  const question = isAsking && asked !== undefined && hydrationFailure === undefined ? (
    <asked.Question theme={theme} columns={cols} rows={rows} directory={asked.directory} isKept={asked.isKept} draft={composerDraft} begun={folderBegun} loads={{ loadsFor, checksNewFiles: seed.checksNewFiles }}
      onSend={() => {
        sendWords(composerDraft.read());
        answerFolder({ kind: "later", wrote: true });
      }}
      onChoice={answerFolder}
      onLeave={() => {
        cancelledRef.current = true;
        onAbortEarly();
      }}
    />
  ) : undefined;
  if (question !== undefined && !seed.fullscreen) return question;

  const look = lookNow;
  // The last chats of the folder are known a moment later: their rows are kept, where the chat will put them.
  const hasCard = seed.hadChats && checked?.opening === undefined && checked?.prompt === undefined;
  const size = look === undefined || checked?.opening !== undefined || checked?.prompt !== undefined ? undefined : starSize(seed.show, cols, rows, seed.fullscreen);
  const place = seed.fullscreen
    ? chatsAtStart({ size, columns: cols, rows, news: seed.news }).place
    : cardPlace({ size, columns: cols, rows, fitsBeside: cardFitsBeside(size, cols, seed.news) });
  const isCardInStart = hasCard && (place === "beside" || place === "below");
  const isStartPage = seed.fullscreen && size !== undefined && hasStartPage(cols, rows);
  const waiting = [...(checked?.prompt !== undefined ? [{ text: plainNameText(checked.prompt) }] : []), ...queued];
  return (
    <Box flexDirection="column" {...(seed.fullscreen ? { height: Math.max(8, rows) } : {})}>
      {/* As in the chat that takes its place: the start stands in its rows of the window, and the message box at the bottom. */}
      <Box flexDirection="column" {...(seed.fullscreen ? { flexGrow: 1, flexShrink: 1, flexBasis: 0, overflow: "hidden" as const } : { flexShrink: 0 })}>
      <Box flexDirection="column" flexShrink={0} marginTop={seed.fullscreen ? rowsAboveStart(size, cols, rows) : 0}>
      <Branding
        theme={theme}
        safetyComes
        cwd={seed.workspaceRoot}
        news={seed.news}
        {...(isCardInStart ? { card: true as const } : {})}
        {...(look === undefined || seed.model === "echo" || checked?.opening !== undefined || checked?.prompt !== undefined ? {} : { model: modelOnScreen(seed) })}
        {...(look === undefined || checked?.opening !== undefined || checked?.prompt !== undefined ? {} : {
          picture: { look, show: seed.show, phase: starIsAway ? "away" : !hasStar ? "comes" : seed.show === "arrives" && seed.moves ? "waits" : "rests", version: cliVersion(), rows, isOwnScreen: seed.fullscreen },
        })}
        {...(seed.branch === undefined ? {} : { branch: seed.branch })}
        columns={cols}
      />
      </Box>
      </Box>
      {isLastPicture ? null : <Box flexDirection="column" flexShrink={0}>
        {question !== undefined ? question : hydrationFailure !== undefined ? (
          <Box flexDirection="column" paddingLeft={1}>
            <Text>{hydrationFailure}</Text>
            <Text color={theme.warn}>Press R to try again, or Ctrl-C to exit.</Text>
          </Box>
        ) : (
          <>
            {opening !== undefined ? <OpeningRow words={opening} theme={theme} /> : queued.length === 0 && rows >= 16 && !isCardInStart && !isStartPage ? hasCard && place === "above" ? <CardGap /> : <StartGap theme={theme} columns={cols} isFirst={seed.firstStart} mayHaveLastChat={!seed.demo && checked?.prompt === undefined && place === "row"} /> : null}
            <Composer
          theme={theme}
          draftStore={composerDraft}
          uncontrolledDraft
          value=""
          onChange={(next) => {
            composerDraft.edit(next);
          }}
          onSubmit={(text, options) => {
            // Behind a message that waits it stays in its place: the chat sends that one first.
            if (options?.asMessage !== true && asksToLeave(text.trim()) && !isSomethingWaiting()) {
              composerDraft.clear();
              setIsLastPicture(true);
              return;
            }
            sendWords(text, options);
          }}
          holdsEnter={holdsKeptWords}
          onLinesKept={enterAgain.stay}
          onPasted={(text) => {
            pastedRef.current = [...pastedRef.current, text];
          }}
          busy={false}
          columns={cols}
          rows={rows}
          kept={keptMessages(waiting.map(({ text }) => ({ line: text, isHeld: false })), rows)}
          said={ctrlCHint ? "Ctrl+C again leaves" : enterAgain.said === undefined ? undefined : NOT_SENT[enterAgain.said]}
          isSaidStrongly
          placeholder={!seed.firstStart || seed.demo ? ASKS_WHAT_TO_DO : isStartPage ? FIRST_ON_PAGE : ASKS_WHAT_TO_DO + HOW_TO_LEAVE}
        />
        <EnterAgainEnds enterAgain={enterAgain} draftStore={composerDraft} />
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
            // While something says why it takes long, that stands there.
            ...(seed.level === undefined || longLoadWords({ loadsFor, checksNewFiles: seed.checksNewFiles }) !== undefined ? {} : { mode: seed.level }),
            ...(seed.demo ? {} : { start: { loadsFor, checksNewFiles: seed.checksNewFiles } }),
          }}
          columns={cols}
          rows={rows}
          frames={seed.spinnerFrames}
          motion={seed.motionLevel}
        />}
          </>
        )}
      </Box>}
    </Box>
  );
}

const hasRoomForQuestion = (size: ReturnType<typeof starSize>, columns: number, rows: number): boolean =>
  size === undefined || cardFitsBelow(size, columns, rows);

/** What a key is in the words that are kept, is known with the core. */
const learnKeys = (): Promise<void> =>
  import("./kept-words.js").then(({ asItIsKept }) => knowKeys(asItIsKept), () => undefined);

/** A line that runs something, and is no message. */
const isCommand = ({ text, options }: QueuedBootSubmit): boolean => options?.asMessage !== true && /^[/!]/u.test(text.trim());

/** Until the star stands on the terminal: at once where there is none, and never longer than this on a machine that has no time. */
const LONGEST_WAIT_FOR_STAR_MS = 400;
/** Ink holds a picture back for a thirtieth of a second. */
const PICTURE_MS = 40;
/** The chat is not loaded later than this for a folder that takes long to read: its code goes on, and the reading beside it. */
const LONGEST_READ_MS = 300;
/** The app is drawn in one piece when letters have kept it from being drawn in slices for so long. */
const LONGEST_IN_SLICES_MS = 400;
/** Within this time the first question notes twice that no key waits (LOOK_MS in folder-question-first.tsx). */
const KEYS_TAKEN_MS = 50;
/** The app is not drawn later than this for that: about as long as its first picture takes. */
const LONGEST_STAY_MS = 150;
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
async function starGoesOut(isAway: boolean, paintPending: (now?: boolean) => boolean): Promise<void> {
  const until = performance.now() + LONGEST_WAIT_FOR_STAR_MS;
  while (!isAway && starOnScreen() === "comes" && performance.now() < until) await pause(1);
  if (starOnScreen() === "none") return;
  paintPending(true); // else Ink holds the picture back, and the code that loads next waits for it
  await inputTurn(); // the terminal gets it, and what was typed meanwhile is read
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
  keepBeforeChat();
  const launchEnv = { ...env }; // before a chat writes some of its options into it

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
  let seed = await readFastBootSeed(expandedArgs, env);
  const question = askedBackground(); // cli-fast-dispatch.ts asked before it loaded this file
  if (question !== undefined) {
    await inputTurn(); // reads what has come by now; the start waits for nothing else
    seed = { ...seed, theme: themeForAnswer(seed) };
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
  const asked = checked === undefined ? await folderQuestion(seed, env) : undefined;
  const out = process.stdout;
  const altScreen = seed.fullscreen && out.isTTY === true;
  // The guard must own the terminal before either alternate-screen or raw-mode entry.
  // guardScreen is idempotent, so App can hand it the final background restoration later.
  if (out.isTTY === true) guardFirstScreen();
  if (altScreen) {
    out.write(`${enterScreen()}\x1b[H`);
  }

  stopStartupProgress();
  showTypingBehindScreen();
  // From the first picture on the box tells a paste from typing. The app keeps the marks on, and they end with the process.
  holdPasteMarks(out);
  let preparedRef: PreparedChatTuiLaunch | undefined;
  let unmountInstance: (() => void) | undefined;
  let abortedEarly = false;
  let noticeStarted = hooks?.startUpdateNotice !== undefined; // with `checked`, `chatCommand` has its own

  const queuedRef: { current: readonly QueuedBootSubmit[] } = { current: [] };
  // At the question about the folder an Enter would send them. The chat puts them into its box when that has an answer.
  const kept = seed.demo || asked !== undefined ? undefined : takeUnsentWords(seed.workspaceRoot, env);
  // Everything is kept and written here, at once: after a crash nothing else runs. The words first, for the terminal can be gone.
  const abortEarly = (isCrash = false): void => {
    if (abortedEarly) return;
    abortedEarly = true;
    const notSent = leaveUnsentWords(env, { isCrash });
    hearOutTerminal(); // after a signal nobody has waited yet, and the keyboard is still ours
    unmountInstance?.();
    try {
      if (altScreen) out.write(leaveScreen());
      out.write(neverSaid());
      out.write(notSent + waitingInputNotSent(queuedRef.current.filter(isCommand).map((item) => item.text)).join(""));
    } catch {
      /* ignore */
    }
    setTerminalGuard(); // the terminal is given back already
  };

  // The rest of the chat still loads. Nobody waits for that: the shell is back at once.
  let isLeaving = false;
  const leave = (code = 0): void => {
    if (isLeaving) return; // a second press changes nothing: it ends in a moment
    isLeaving = true;
    const until = performance.now() + ANSWER_WAIT_MS, keysUntil = performance.now() + KEYS_WAIT_MS;
    if (waitsForKeys()) void learnKeys();
    const go = (): void => {
      askedBackground()?.forget();
      abortEarly();
      (hooks?.exit ?? ((status: number) => process.exit(status)))(code);
    };
    // Over a slow line the terminal's answer about its background can still be on its way. The shell would get it as typed text.
    const wait = (): void => {
      if ((askedBackground()?.isOut() === true && performance.now() < until) || (waitsForKeys() && performance.now() < keysUntil)) setTimeout(wait, 10);
      else go();
    };
    wait();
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
        // There is no room above a box at the bottom, and the next picture would cover the words: the chat says them.
        say: (text) => (altScreen ? sayInChat(text) : screen.say(text.endsWith("\n") ? text : `${text}\n`)),
        opens: screen.opens,
        leave: async () => {
          await screen.settled();
          if (waitsForKeys()) await Promise.race([learnKeys(), new Promise((resolve) => setTimeout(resolve, KEYS_WAIT_MS).unref())]);
          takeAway();
          abortEarly();
        },
        hooks: {
          alreadyInAltScreen: altScreen,
          framePainted: true,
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

  // These stay until the program ends: with no listener left Ink's own would end it before the words are kept.
  const onSig = (signal: NodeJS.Signals): void => {
    if (preparedRef !== undefined) {
      if (signal !== "SIGHUP") void inputTurn().then(inputTurn).then(() => preparedRef?.lifecycle.exitProcess(0)); // the chat hears that one itself
      return;
    }
    // What was typed while the code loaded has not been read yet, here and while the chat takes its place.
    void inputTurn().then(inputTurn).then(() => (preparedRef === undefined ? leave(128 + constants.signals[signal]) : preparedRef.lifecycle.exitProcess(0)));
  };
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const signal of signals) process.on(signal, onSig);
  // After a crash too. When the chat stands, it does this itself.
  const onEnd = (): void => {
    if (preparedRef === undefined) abortEarly(true);
  };
  process.once("exit", onEnd);

  // Its first picture is 40 ms of work alone, so the patterns that the message box uses for the first time have a turn of their own.
  await loopTurn();
  keysHidden("what comes next");
  await loopTurn();
  let aboveScreen: ((text: string) => void) | undefined;
  const { waitUntilExit, unmount, clear } = render(
    createElement(BootableChatRoot, {
      args: expandedArgs,
      checked,
      runChecks,
      seed,
      asked,
      env,
      altScreen,
      onAppLoaded: (writeAboveScreen, isFailed = false) => {
        aboveScreen = writeAboveScreen;
        // The command that goes on with this chat repeats the options of this start (`chatCommand` does it for its own).
        if (checked === undefined && !isFailed) void import("../go-on-command.js").then(({ rememberLaunch }) => rememberLaunch(expandedArgs, launchEnv));
        if (noticeStarted || (checked !== undefined && !isFailed)) return;
        noticeStarted = true;
        void maybeShowChatUpdateNotice(
          expandedArgs,
          { workspace: seed.workspaceRoot, env },
          altScreen ? sayInChat : writeAboveScreen, ...(isFailed ? [0] : []),
        );
      },
      onReadyBind: (prep) => {
        preparedRef = prep;
        prep.bindUnmount(unmount);
        prep.openTerminalTitle();
        tellUntrustedCertificate(prep.appProps.initialStatus?.providerId, launchEnv, altScreen ? sayInChat : (text) => { if (!toldInChat(text)) aboveScreen?.(`${text}\n`); });
      },
      onAbortEarly: leave,
      queuedRef,
      kept,
    }),
    { exitOnCtrlC: false },
  );
  unmountInstance = unmount;
  if (out.isTTY === true) guardFirstScreen(); // idempotent handoff after Ink has drawn the first picture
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
    for (const signal of signals) process.removeListener(signal, onSig);
    process.removeListener("exit", onEnd);
    if (preparedRef === undefined) setTerminalGuard();
    if (preparedRef !== undefined) {
      preparedRef.disposeRejectionHandler();
      exitCode = preparedRef.lifecycle.exitProcess(exitCode);
      endChat(exitCode);
    }
  }
  process.exitCode = exitCode;
  return true;
}

// Imported last (hoisted) so the lines above keep their numbers.
import { loopTurn } from "../../loop-turn.js";
import { keysHidden } from "../hidden-keys.js";
import { asksToLeave, waitingInputNotSent } from "./exit-epilogue.js";
import { keyRuns } from "./held-key.js";
import { expandPastePlaceholders } from "./paste-collapse.js";
import { clearedJustNow, hasKeptWords, isTooEarly, keptInBox, knowKeys, leaveUnsentWords, takeUnsentWords, waitsForKeys, wasCleared, wordsAreIn } from "./unsent-words.js";
import { plainConfigChoice } from "../config-model-choice.js";
import { holdPasteMarks } from "../../terminal-paste-marks.js";
import { EnterAgainEnds, NOT_SENT, useEnterAgain } from "./components/enter-again.js";
import { plainNameText } from "../terminal-text-sanitizer.js";
import { clearFirstScreen, standFirstScreen } from "../first-screen.js";
import { keepBeforeChat, neverSaid, sayInChat, toldInChat } from "../before-chat.js";
import { newLines, noMessageSentYet } from "./whats-new.js";
import { cardFitsBelow, hasStartPage, rowsAboveStart, showFor, starSize, type StartLook, startLook, startMoves, type StartShow } from "./start-picture.js";
import { starOnScreen } from "./components/StartStar.js"; import { tuiColourDepth } from "./theme.js";
import { startFailed } from "../start-is-good.js"; import { widthVersion } from "../cell-width.js";

/** The chat's own files cannot be loaded. After two such starts the launcher goes back, and a repaired version may be out. */
function cannotLoad(error: unknown, look: () => void): never {
  startFailed(error);
  look();
  throw error;
}
import { NO_KEY_YET, START_READABLE_MS } from "./folder-question-start.js";
import type { FolderBegun, TrustPromptChoice } from "./folder-question-words.js";
