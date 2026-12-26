import { existsSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createElement, useEffect, useRef, useState } from "react";
import { Box, render, Text, useInput, useStdin, useStdout } from "ink";
import { markBinOwnsProcess } from "../../bin-process.js";
import { stopStartupProgress } from "../../startup-progress.js";
import { chatLaunchError, shouldRouteToChatTui } from "../../chat-command/tui-routing.js";
import { chatPromptArgument, expandBackendModelArgument, separateFlagValues, splitAtPromptText } from "../../chat-command/launch-args.js";
import { maybeShowChatUpdateNotice } from "../../chat-command/update-notice.js";
import { chatProviderCatalogEntryForBackend } from "../provider-catalog-data.js";
import { CONNECT_VENDORS, DEFAULT_MODELS, vendorEnvApiKey } from "../../connect/vendor-metadata.js";
import { useComposerDraft } from "./composer-draft.js";
import { Branding } from "./components/Branding.js";
import { Composer, type ComposerSubmitOptions } from "./components/Composer.js";
import { StatusBar } from "./components/StatusBar.js";
import { TipsBar } from "./components/TipsBar.js";
import { DEFAULT_MOTION_LEVEL, type MotionLevel } from "./motion.js";
import {
  DEFAULT_TUI_THEME_NAME,
  detectColorCapability,
  resolveSpinnerFrames,
  resolveTuiTheme, setAutoThemeBackground, setTuiColourDepth,
  type TuiTheme,
} from "./theme.js";
import { configureInstalledThemes } from "./themes.js"; import { drawnColourDepth } from "./drawn-colour-depth.js"; import { backgroundWithoutAsking } from "./terminal-background.js";
import { cliVersion } from "../../cli-version.js";
import { installCrashHook } from "../../telemetry/crash-hook.js";
import type { PreparedChatTuiLaunch } from "./entry.js";
import { useTerminalInputGuard } from "./use-terminal-input-guard.js";
import { inputTurn, loadChatApp } from "./load-app.js";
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

interface QueuedBootSubmit {
  readonly text: string;
  readonly options?: ComposerSubmitOptions;
}

interface FastBootSeed {
  readonly theme: TuiTheme;
  readonly model: string;
  readonly backend?: string;
  readonly tipsEnabled: boolean;
  /** Nobody has sent a message from this home yet: the App shows its welcome card then, so this picture does too. */
  readonly firstStart: boolean;
  readonly motionLevel: MotionLevel;
  readonly spinnerFrames: readonly string[];
  readonly workspaceRoot: string;
  readonly fullscreen: boolean;
  readonly demo: boolean;
  readonly statusLabel: string;
  readonly hasCachedBackground: boolean;
}

function ownFlagValue(args: readonly string[], flag: string): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i]!;
    if (tok === flag && i + 1 < args.length && !args[i + 1]!.startsWith("-")) {
      return args[i + 1];
    }
    if (tok.startsWith(`${flag}=`)) {
      const val = tok.slice(flag.length + 1);
      return val.length > 0 ? val : undefined;
    }
  }
  return undefined;
}

/** Whether the person's message history is still empty (`input-history-store.ts` writes it with the first message). */
function noMessageSentYet(file: string): boolean {
  try {
    return statSync(file).size === 0;
  } catch {
    return true;
  }
}

function readJsonSafe(file: string): Record<string, unknown> | undefined {
  if (!existsSync(file)) return undefined;
  try {
    const parsed = readJsonFileSync(file);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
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

function hasManagedSettingsPresent(env: NodeJS.ProcessEnv): boolean {
  if (
    Object.hasOwn(env, "OMEGA_MANAGED_SETTINGS_PATH") &&
    (env["OMEGA_MANAGED_SETTINGS_PATH"]?.trim().length ?? 0) > 0
  ) {
    return true;
  }
  if (
    Object.hasOwn(env, "OMEGA_MANAGED_POLICY_CACHE_PATH") &&
    (env["OMEGA_MANAGED_POLICY_CACHE_PATH"]?.trim().length ?? 0) > 0
  ) {
    return true;
  }
  const sysPath =
    process.platform === "darwin"
      ? "/Library/Application Support/Omega/managed-settings.json"
      : process.platform === "win32"
        ? path.join(env["ProgramData"] ?? "C:\\ProgramData", "Omega", "managed-settings.json")
        : "/etc/omega/managed-settings.json";
  return existsSync(sysPath);
}

function resolveOmegaDir(env: NodeJS.ProcessEnv): string {
  const override = env["OMEGA_HOME"]?.trim();
  if (override && override.length > 0) return path.resolve(override);
  const home = env["HOME"]?.trim();
  return path.join(home && home.length > 0 ? home : os.homedir(), ".omega");
}

function readFastBootSeed(args: readonly string[], env: NodeJS.ProcessEnv): FastBootSeed {
  const demo = args.includes("--demo");
  const fullscreen = args.includes("--fullscreen");
  const plain = args.includes("--plain");
  const workspaceRoot = path.resolve(ownFlagValue(args, "--workspace") ?? process.cwd());
  const omegaDir = resolveOmegaDir(env);

  const prefs = readJsonSafe(path.join(omegaDir, "tui-preferences.json"));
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
  const theme = resolveTuiTheme(noColor ? "plain" : (savedThemeName ?? DEFAULT_TUI_THEME_NAME));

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

  return {
    theme,
    model,
    ...(backend !== undefined ? { backend } : {}),
    tipsEnabled,
    firstStart: noMessageSentYet(path.join(omegaDir, "chat-input-history.jsonl")),
    motionLevel,
    spinnerFrames,
    workspaceRoot,
    fullscreen,
    demo,
    statusLabel: demo ? "demo · ready" : "ready",
    hasCachedBackground,
  };
}

/** Value flags that fast-boot handles directly; every other value flag steps aside to `chatCommand`. */
export const FAST_BOOT_ALLOWED_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "--backend",
  "--model",
  "--workspace",
]);

/** Boolean flags that fast-boot handles directly; every other flag steps aside to `chatCommand`. */
export const FAST_BOOT_ALLOWED_BOOL_FLAGS: ReadonlySet<string> = new Set([
  "--tui",
  "--demo",
  "--fullscreen",
  "--plain",
  "--onboarding",
  "--getstarted",
  "--no-onboarding",
]);

/**
 * Strict flag allowlist for fast-boot: returns `true` only when every argv token is a flag
 * fast-boot explicitly supports (with a non-empty, non-flag value for value flags). Any other
 * flag (such as `--worktree`, `--max-budget-usd`, `--spend-*`, `--verify-*`, `--continue`,
 * `--permission-profile`, unknown typos, positional prompts, or future `chatCommand` flags)
 * returns `false` so `chatCommand` runs its full pre-launch validation and setup before any UI.
 */
export function hasOnlyFastBootAllowedArgs(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i]!;
    if (!tok.startsWith("--") || tok === "--") {
      return false;
    }
    const eq = tok.indexOf("=");
    if (eq >= 0) {
      const flag = tok.slice(0, eq);
      const val = tok.slice(eq + 1);
      if (!FAST_BOOT_ALLOWED_VALUE_FLAGS.has(flag) || val.length === 0) {
        return false;
      }
      continue;
    }
    if (FAST_BOOT_ALLOWED_BOOL_FLAGS.has(tok)) {
      continue;
    }
    if (FAST_BOOT_ALLOWED_VALUE_FLAGS.has(tok)) {
      const next = args[i + 1];
      if (next === undefined || next.length === 0 || next.startsWith("-")) {
        return false;
      }
      i += 1;
      continue;
    }
    return false;
  }
  return true;
}

function readConfiguredBackend(raw: Record<string, unknown> | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const chatSection =
    Object.hasOwn(raw, "chat") &&
    typeof raw["chat"] === "object" &&
    raw["chat"] !== null &&
    !Array.isArray(raw["chat"])
      ? (raw["chat"] as Record<string, unknown>)
      : undefined;
  const candidate =
    chatSection !== undefined &&
    Object.hasOwn(chatSection, "backend") &&
    typeof chatSection["backend"] === "string"
      ? chatSection["backend"]
      : Object.hasOwn(raw, "backend") && typeof raw["backend"] === "string"
        ? raw["backend"]
        : undefined;
  const trimmed = candidate?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Verify that any explicit `--backend` (or saved chat-config backend) is a built-in catalog
 * backend without loading `@omega/core`. Unknown names (e.g. `--backend nosuchvendor`), custom
 * providers from `OMEGA_PROVIDERS_FILE`, and canonical `<backend>/<model>` forms return `false`
 * so `chatCommand` runs `refuseUnknownChatBackend` before painting any UI.
 */
function hasFastBootKnownBackend(args: readonly string[], env: NodeJS.ProcessEnv): boolean {
  if (args.includes("--demo")) return true;
  if (withPlainNames(args, env).changed.length > 0) return false; // `chatCommand` says which name it changed
  let explicitBackend: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i]!;
    if (tok === "--backend") {
      const val = args[i + 1];
      if (val === undefined || val.trim().length === 0 || val.startsWith("-")) return false;
      if (chatProviderCatalogEntryForBackend(val) === undefined) return false;
      explicitBackend = val;
      i += 1;
      continue;
    }
    if (tok.startsWith("--backend=")) {
      const val = tok.slice("--backend=".length);
      if (val.trim().length === 0 || chatProviderCatalogEntryForBackend(val) === undefined)
        return false;
      explicitBackend = val;
    }
  }
  if (explicitBackend !== undefined) return true;
  const workspaceRoot = path.resolve(ownFlagValue(args, "--workspace") ?? process.cwd());
  const projectCfg = readJsonSafe(path.join(workspaceRoot, ".omega", "chat.config.json"));
  const globalCfg = readJsonSafe(path.join(resolveOmegaDir(env), "config.json"));
  const savedBackend = readConfiguredBackend(projectCfg) ?? readConfiguredBackend(globalCfg);
  if (
    savedBackend !== undefined &&
    chatProviderCatalogEntryForBackend(savedBackend) === undefined
  ) {
    return false;
  }
  return true;
}

/** Optional runtime seams for deterministic unit tests of {@link tryRunFastChatTui}. */
export interface FastBootRuntimeHooks {
  readonly env?: NodeJS.ProcessEnv;
  readonly stdinIsTty?: boolean;
  readonly markOwnsProcess?: () => void;
  readonly startUpdateNotice?: (
    args: readonly string[],
    workspaceRoot: string,
    env: NodeJS.ProcessEnv,
  ) => void;
  readonly renderBoot?: (args: readonly string[], seed: FastBootSeed) => Promise<number>;
}

function BootableChatRoot({
  args,
  seed,
  env,
  altScreen,
  onAppLoaded,
  onReadyBind,
  onAbortEarly,
  queuedRef,
}: {
  readonly args: readonly string[];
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
  const [prepared, setPrepared] = useState<PreparedChatTuiLaunch | undefined>(undefined);
  const [hydrationFailure, setHydrationFailure] = useState<string | undefined>(undefined);
  const [hydrationAttempt, setHydrationAttempt] = useState(0);
  const [queued, setQueued] = useState<readonly QueuedBootSubmit[]>([]);
  const [ctrlCHint, setCtrlCHint] = useState(false);
  const lastCtrlCRef = useRef(0);
  const composerDraft = useComposerDraft({ subscribeToPaint: false });
  const { stdout, write: writeAboveScreen } = useStdout();
  const cols = stdout?.columns ?? 80;
  const rows = stdout?.rows ?? 24;
  const cancelledRef = useRef(false);

  useEffect(() => {
    let active = true;
    // Yield via setImmediate so Ink flushes Frame 0 to stdout BEFORE synchronous ESM module loading runs.
    const handle = setImmediate(() => {
      void (async () => {
        try {
          const { prepareChatTuiLaunch } = await loadChatApp();
          if (active && !cancelledRef.current) onAppLoaded(writeAboveScreen);
          const result = await prepareChatTuiLaunch(
            args,
            {},
            {
              alreadyInAltScreen: altScreen,
              leftAltScreen: () => cancelledRef.current,
              skipOsc11Probe: true,
            },
          );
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
    const draftAtSwap = composerDraft.read();
    const submitsAtSwap = queuedRef.current;
    return (
      <CrashBoundary onCrash={prepared.exitOnCrash}>
        <ChatAppComp
          {...prepared.appProps}
          keysWereTaken
          {...(draftAtSwap.length > 0 ? { initialDraft: draftAtSwap } : {})}
          {...(submitsAtSwap.length > 0 ? { initialSubmits: submitsAtSwap } : {})}
          {...(lastCtrlCRef.current > 0 ? { firstCtrlCAt: lastCtrlCRef.current } : {})}
        />
      </CrashBoundary>
    );
  }

  return (
    <Box flexDirection="column" {...(seed.fullscreen ? { height: Math.max(8, rows) } : {})}>
      {seed.firstStart ? (
        <Box marginBottom={1} flexDirection="column">
          <Branding
            theme={seed.theme}
            model={seed.model}
            sandbox
            cwd={seed.workspaceRoot}
            columns={cols}
          />
        </Box>
      ) : null}
      <Box flexDirection="column" flexShrink={0}>
        {hydrationFailure !== undefined ? (
          <Box flexDirection="column" paddingLeft={1}>
            <Text>{hydrationFailure}</Text>
            <Text color={seed.theme.warn}>Press R to retry startup hydration, or Ctrl-C twice to exit.</Text>
          </Box>
        ) : (
          <>
            {queued.length > 0 ? (
              <Box flexDirection="column" paddingLeft={1}>
                {queued.slice(0, 4).map((q, i) => (
                  <Text key={i} color={seed.theme.muted}>{`⏳ ${i + 1}. ${q.text}`}</Text>
                ))}
              </Box>
            ) : null}
            <Composer
          theme={seed.theme}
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
          busy={false}
          columns={cols}
          placeholder="type a task, or /help"
        />
        {ctrlCHint ? <Text color={seed.theme.warn}>{"press Ctrl-C again to exit"}</Text> : null}
        {/* Same place and rule as the App's tip: above the status bar, hidden while the draft holds text. */}
        <TipsBar
          theme={seed.theme}
          visible={seed.tipsEnabled && rows > 12}
          draftStore={composerDraft}
          turnCount={0}
          motion={seed.motionLevel}
          columns={cols}
        />
        <StatusBar
          theme={seed.theme}
          status={{
            model: seed.model,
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
          }}
          columns={cols}
          frames={seed.spinnerFrames}
          motion={seed.motionLevel}
        />
          </>
        )}
      </Box>
    </Box>
  );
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
  const { flags: rawArgs, promptText } = splitAtPromptText(separateFlagValues(typedArgs));
  if (promptText.length > 0) return false; // a prompt is one turn, which chatCommand runs
  const env = hooks?.env ?? process.env;
  const stdinIsTty = hooks?.stdinIsTty ?? process.stdin.isTTY === true;
  if (rawArgs.includes("--help") || rawArgs.includes("-h")) return false;
  if (!shouldRouteToChatTui(rawArgs, {}, stdinIsTty)) return false;
  if (!hasOnlyFastBootAllowedArgs(rawArgs)) return false;

  // Step aside when managed settings apply so the full managed launch preflight can refuse
  // blocked `--model` or `--full-access` before Ink mounts (zero-core fast check).
  if (hasManagedSettingsPresent(env)) {
    return false;
  }

  const refusal = chatLaunchError(rawArgs, env);
  if (refusal !== undefined) {
    if (refusal.exitCode === 2 && refusal.stdout !== true) process.stderr.write(refusal.message);
    else process.stdout.write(refusal.message);
    process.exitCode = refusal.exitCode;
    return true;
  }

  const expandedArgs = expandBackendModelArgument(rawArgs);
  if (chatPromptArgument(expandedArgs) !== undefined) {
    return false;
  }
  if (!hasFastBootKnownBackend(expandedArgs, env)) {
    return false;
  }

  // A key only in the environment is asked about once, in one plain line before the full screen (env-key-question.ts).
  if (CONNECT_VENDORS.some((vendor) => vendorEnvApiKey(vendor, env) !== undefined)) {
    const { envKeyToAsk } = await import("../../chat-command/env-key-question.js");
    if (await envKeyToAsk(expandedArgs, { env }) !== undefined) return false;
  }

  const workspaceNote = openChatWorkspace(expandedArgs);
  if (workspaceNote !== undefined) {
    stopStartupProgress(); // or the note lands on the end of its line
    process.stderr.write(workspaceNote);
  }

  // The fast path IS the bin: claim process ownership so `/cd` relaunch and `omega sessions --live`
  // behave identically to `chatCommand`, and kick off the non-blocking update check.
  (hooks?.markOwnsProcess ?? markBinOwnsProcess)();

  await configureInstalledThemes(env);
  const seed = readFastBootSeed(expandedArgs, env);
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
  let preparedRef: PreparedChatTuiLaunch | undefined;
  let unmountInstance: (() => void) | undefined;
  let abortedEarly = false;
  let noticeStarted = hooks?.startUpdateNotice !== undefined;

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

  const onSig = (): void => {
    if (preparedRef !== undefined) {
      preparedRef.lifecycle.exitProcess(0);
      return;
    }
    abortEarly();
  };
  process.once("SIGINT", onSig);
  process.once("SIGTERM", onSig);

  const { waitUntilExit, unmount } = render(
    createElement(BootableChatRoot, {
      args: expandedArgs,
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
      onAbortEarly: abortEarly,
      queuedRef,
    }),
    { exitOnCtrlC: false },
  );
  unmountInstance = unmount;
  // This start never passes through cli-main, which reports an uncaught error for every other command. The sender
  // loads after the first screen, with the chat's own code that needs it anyway.
  let crashSender: typeof import("../../telemetry/index.js") | undefined;
  installCrashHook({ subcommand: "chat", surface: "cli", start: "fast", version: cliVersion(), workspaceRoot: seed.workspaceRoot, sender: () => crashSender });
  setImmediate(() => {
    void import("../../telemetry/index.js").then((loaded) => {
      crashSender = loaded;
    }).catch(() => undefined);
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
    }
  }
  process.exitCode = exitCode;
  return true;
}

// Imported last (hoisted) so the lines above keep their numbers.
import { readJsonFileSync } from "../../json-file.js";
import { waitingInputNotSent } from "./exit-epilogue.js";
import { withPlainNames } from "../../chat-command/plain-names.js";
import { plainConfigChoice } from "../config-model-choice.js";
