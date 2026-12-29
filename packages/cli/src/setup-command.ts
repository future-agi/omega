import { readFileSync } from "node:fs";
import path from "node:path";
import { EchoModelProvider, LocalSandbox, probeSandboxDocker, resolveSandboxNetworkConfinement, type SandboxNetworkNoneHostInput } from "@omega/core";
import { RedactedSecret } from "./connect/redacted-secret.js";
import { type OmegaConnectStore, canChatOn, isUnusedClaudeToken, type ConnectVendor } from "./connect/store.js";
import { OmegaProviderStore } from "./providers/provider-store.js";
import { getProviderCredential, normalizeProviderId } from "./auth/keyring.js";
import {
  API_KEY_ENV, CONNECT_VENDORS,
  DEFAULT_MODELS,
  UNUSED_CLAUDE_TOKEN_REASON,
  VENDOR_PROFILES,
  defaultModelForVendor,
  vendorEnvApiKey,
  vendorForBackend
} from "./connect/backend.js";
import { resolveConnectBackend } from "./connect/spelled-backend.js";
import { CONNECT_OAUTH_VENDORS, hasUsableOAuthClient } from "./connect/providers.js";
import { API_KEY_VENDORS, LOCAL_SERVER_VENDORS, localServerLine, localServerVendorsText, looksLikePastedCredential } from "./connect/vendor-argument.js";
import { localServerNextStep, setupProviderFlag, setupProviderRefusal, setupVendorWithoutTerminal, setupWordNotUsed, writeSetupProviderRefusal, type SetupProviderFlag } from "./connect/setup-provider-flag.js";
import { askForKey, authCommand, behindHiddenField, KEY_TYPED_NOTE, KeyTypedError, loginViaOAuth, signInWithoutChatNote, readLine, closeInteractivePrompt, PromptInterruptedError, type AuthCommandIo } from "./auth-command.js";
import { claudeCodeSubscriptionRoute, replaceUnusedClaudeTokenWithApiKey } from "./auth-claude-routes.js";
import { CLAUDE_CODE_BACKEND, CLAUDE_CODE_DEFAULT_MODEL, claudeCodeBinaryPresent } from "./chat/claude-code-backend.js";
import { detectReusableLoginEntries, reusableLoginDetectedNotice, type ReusableLoginEntry } from "./chat/reusable-login.js";
import { checkCurrentModelPolicy, checkManagedLoginPolicy, loadManagedSettings } from "./chat/managed-settings.js";
import { defaultOpenBrowser } from "./open-browser.js";
import {
  loadChatConfig,
  persistDefaultUserChatBackend,
  pickChatConfig,
  projectChatConfigPath,
  readChatConfigFileForWrite,
  userChatConfigPath,
  withChatConfigFileLock,
  writeChatConfigFileAtomicallyWhileLocked,
  writeProjectChatConfig,
  type ChatConfig
} from "./chat/config.js";
import { chooseLocalServerModel, isLocalServerVendor, probeLocalServer } from "./connect/local-server-probe.js";
import {
  CHAT_SETUP_ANSWER_FILE_APPLY_COMMAND,
  CHAT_SETUP_ANSWER_FILE_DRY_RUN_COMMAND,
  CHAT_SETUP_NEXT_COMMAND,
  CHAT_SETUP_NOW_COMMAND,
  CHAT_SETUP_PROGRESS_COMMAND,
  CHAT_SETUP_SMOKE_COMMAND,
  CHAT_SETUP_VERIFY_COMMAND,
  buildChatSetupPlan,
  buildChatSetupSmoke,
  buildChatSetupVerify,
  formatSetupPlan,
  formatSetupSmoke,
  formatSetupVerify,
  liveModelSmokeCheck,
  type ChatSetupPlan,
  type ChatSetupSmokeCheck,
  type ChatSetupSmoke,
  type ChatSetupVerify
} from "./chat/setup-wizard.js";
import { chatNetworkNoneHost, chatSandboxPolicy } from "./chat/sandbox-policy.js";
import { chatProjectNetworkSandbox, type ChatProjectNetworkSandbox } from "./chat/sandbox-start-line.js";
import { chatProviderBackendChoices, chatProviderCatalogEntryForBackend } from "./chat/provider-catalog.js";
import { customProvidersPath, loadCustomProviders } from "./chat/custom-providers.js";

const VENDORS: readonly ConnectVendor[] = CONNECT_VENDORS;
const withAliases = (vendor: ConnectVendor): string => {
  const aliases = VENDOR_PROFILES[vendor].aliases?.join(", ");
  return aliases === undefined ? vendor : `${vendor} (${aliases})`;
};
/** The vendors that need a key, then the local servers that need none (connect/vendor-argument.ts). */
const SETUP_VENDOR_SUMMARY = API_KEY_VENDORS.map(withAliases).join(" · ");
const SETUP_LOCAL_SERVER_SUMMARY = LOCAL_SERVER_VENDORS.map(withAliases).join(" · ");
const TOP_LEVEL_SETUP_DRY_RUN_COMMAND = "omega setup --answers <json-or-file> --dry-run --check";
const TOP_LEVEL_SETUP_APPLY_COMMAND = "omega setup --answers <json-or-file> --apply --check --yes";

interface SetupSandboxBlock {
  readonly project: ChatProjectNetworkSandbox;
  /** A safe, user-facing explanation of why the project's shell cannot be started. */
  readonly summary: string;
  readonly reason?: string;
  readonly fix?: string;
}

/** The project sandbox must be runnable before setup can call any credential/backend combination ready. */
function setupSandboxBlock(workspaceRoot: string, host?: SandboxNetworkNoneHostInput): SetupSandboxBlock | undefined {
  const project = chatProjectNetworkSandbox(workspaceRoot);
  if (project === undefined) return undefined;

  // `network: "egress"` has a stricter Linux probe than `network: "none"` (it also needs
  // `ip` and `setpriv` to bring up and then de-privilege the loopback bridge). Re-resolve
  // the exact local policy here rather than using the network-none report as a proxy.
  if (project.mode === "local" && project.network === "egress") {
    try {
      const plan = resolveSandboxNetworkConfinement({
        network: project.network,
        egressAllowlist: project.egressAllowlist ?? [],
        ...(host?.platform === undefined ? {} : { platform: host.platform }),
        ...(host?.hasExecutable === undefined ? {} : { hasExecutable: host.hasExecutable }),
        ...(host?.probeNamespace === undefined ? {} : { probeNamespace: host.probeNamespace }),
        ...(host?.probeEgressNamespace === undefined ? {} : { probeEgressNamespace: host.probeEgressNamespace })
      });
      if (plan.enforcement === "enforced") return undefined;
      const reason = plan.reason ?? "no network confinement mechanism available";
      return {
        project,
        summary: `network "egress": a local sandbox cannot enforce it on this host (${reason}), so its shell commands will be refused`,
        reason,
        ...(plan.fix === undefined ? {} : { fix: plan.fix })
      };
    } catch (error) {
      const reason = error instanceof Error ? error.message : "invalid local egress sandbox policy";
      return {
        project,
        summary: "network \"egress\": this project's local sandbox policy is invalid, so its shell commands will be refused",
        reason,
        fix: "fix egressAllowlist in omega.agent.json"
      };
    }
  }

  const report = chatNetworkNoneHost(host);
  if (project.mode === "local") {
    return report.enforceable
      ? undefined
      : {
          project,
          summary: report.summary,
          ...(report.reason === undefined ? {} : { reason: report.reason }),
          ...(report.fix === undefined ? {} : { fix: report.fix })
        };
  }

  // A Docker project needs Docker even when this host can enforce a local network-none sandbox.
  // The host report deliberately skips the Docker probe on an enforcing host, so ask Docker directly
  // rather than treating an omitted `report.docker` as an unusable daemon.
  const docker = (host?.probeDocker ?? probeSandboxDocker)();
  if (docker.usable) return undefined;
  const reason = docker.reason;
  return {
    project,
    summary: `network "none": this project's Docker sandbox cannot run on this host (${reason}), so its shell commands will be refused`,
    reason,
    fix: "install Docker and make its daemon usable"
  };
}

function formatSetupSandboxBlock(block: SetupSandboxBlock, says = "✗ Not ready to chat"): string {
  const project = `${block.project.file} sets a ${block.project.mode} sandbox with network "${block.project.network}"`;
  const outcome = block.project.mode === "local"
    ? "this host cannot enforce that local network policy"
    : "that sandbox needs a usable Docker daemon on this host";
  const fix = block.fix ?? "run omega doctor sandbox for the host-specific fix";
  const fixLine = block.summary.includes("Fix:") ? "" : `  Fix: ${fix}.\n`;
  return `${says}: ${project}; ${outcome}.\n` +
    `  Host report: ${block.summary}.\n` +
    fixLine +
    "  Details: omega doctor sandbox\n";
}

function writeOut(io: AuthCommandIo, text: string): void {
  io.stdout.write(text);
}

/**
 * `omega setup` — the frictionless first-run wizard. v1 GA scope is the Mode C (API-key) spine plus
 * detection: it auto-detects already-usable backends (stored credentials, then API-key env vars),
 * reports a ready-to-chat state when one exists, and otherwise guides the user to store an API key.
 * The Claude routes are named, never run silently: `omega login claude` (an Anthropic Console API key)
 * and `omega login --reuse` (a Claude subscription through the user's own Claude Code, F-L04-03).
 */
export async function setupCommand(args: readonly string[], io: AuthCommandIo): Promise<number> {
  const setupStartedAt = Date.now();
  const emitSetupTelemetry = async (exitCode: number, step: string): Promise<number> => {
    try {
      const { bucketDurationMs, getTelemetryClient } = await import("./telemetry/index.js");
      const dur = Math.max(0, Date.now() - setupStartedAt);
      getTelemetryClient({ env: io.env ?? process.env }).capture("tui_onboarding_completed", {
        step,
        outcome: exitCode === 0 ? "completed" : "abandoned",
        skipped: exitCode !== 0,
        duration_ms: dur,
        duration_bucket: bucketDurationMs(dur)
      });
    } catch {
      // Never affect setup exit code.
    }
    return exitCode;
  };
  void emitSetupTelemetry;
  if (args.includes("--help") || args.includes("-h")) {
    writeOut(io, setupHelp());
    return 0;
  }
  const names = withPlainNames([], io.env ?? process.env); // a model variable is shown in several lines below
  if (names.env !== (io.env ?? process.env)) io = { ...io, env: names.env };
  if (names.changed.length > 0) (io.stderr ?? process.stderr).write(plainNamesNotice(names.changed, "setup"));
  const interactive = io.prompt !== undefined || io.isTty !== false;
  const typed = setupProviderFlag(args);
  if (typed.kind === "unknown" && isServiceAddress(typed.token)) return await (await import("./connect-address-command.js")).connectAddress(typed.token, args, { stdout: io.stdout, ...(io.stderr !== undefined ? { stderr: io.stderr } : {}), ...(io.env !== undefined ? { env: io.env } : {}), ...(io.fetch !== undefined ? { fetch: io.fetch } : {}), ...(io.prompt !== undefined ? { prompt: io.prompt } : {}), ...(io.isTty !== undefined ? { isTty: io.isTty } : {}) });
  const notUsed = setupWordNotUsed(typed, args, interactive && !isHeadlessSetupCommand(args) && !args.includes("--json"));
  if (notUsed !== undefined) (io.stderr ?? process.stderr).write(notUsed);
  const named: SetupProviderFlag = notUsed !== undefined || (typed.kind === "unknown" && typed.flag === "vendor") ? { kind: "none" } : typed;
  const namedVendor = named.kind === "vendor" ? named.vendor : undefined; // --provider <vendor> (lead ruling 410 Q1)
  const namedClaudeCode = named.kind === "claude-code";
  const refusal = setupProviderRefusal(named, isHeadlessSetupCommand(args) || args.includes("--json")); // exit 2 (lead rulings 309, 410)
  if (refusal !== undefined || isHeadlessSetupCommand(args)) return await emitSetupTelemetry(refusal !== undefined ? writeSetupProviderRefusal(io, refusal) : await runHeadlessChatSetup(args, io), "headless");
  const env = io.env ?? process.env;
  const store = io.store ?? savedKeyStore(env);
  if (io.store === undefined) noteSavedProfileHome(env, io.stderr ?? process.stderr);
  const config = await store.load();
  const json = args.includes("--json");
  const verbose = args.includes("--verbose"); // the chat setup contract sheet, also in --json
  const workspaceRoot = path.resolve(io.workspaceRoot ?? process.cwd());
  const projectId = path.basename(workspaceRoot) || "workspace";

  const sandboxBlock = setupSandboxBlock(workspaceRoot, io.sandboxNetworkHost);
  // At a terminal `omega setup openai` sets up that vendor, as --provider does; the word was ignored, and still is without one.
  const askedVendor = namedVendor ?? (json || !interactive || args[0] === undefined || args[0].startsWith("-") ? undefined : setupAnswerVendor(args[0]));
  // At a terminal the ways to connect are a list to pick from (setup-connect.ts). A script, a pipe and a name that is given go on as before.
  const picks = !json && interactive && askedVendor === undefined && !namedClaudeCode && io.prompt === undefined && io.stdout === process.stdout &&
    process.stdin.isTTY === true && process.stdout.isTTY === true && env.TERM !== "dumb";
  if (!json && interactive && !picks) {
    writeOut(io, "omega setup · let's get a chat backend ready.\n");
    writeOut(io, `Credentials live in ${store.file} (0600, never printed).\n\n`);
  }
  const detectedReady = (await detectReadySetupBackends(config, env, store.dir)).filter((backend) => askedVendor === undefined || backend.backend === askedVendor);
  const { allowed: ready, blocked: blockedReady } = filterSetupReadyByPolicy(detectedReady, config, workspaceRoot, env);
  const savedChatCfg = loadChatConfig(workspaceRoot, env);
  const claudeCodeReadyState = evaluateSetupClaudeCodeReadiness({ namedVendor: askedVendor, savedChatCfg, env, io });
  if (claudeCodeReadyState.blocked !== undefined) blockedReady.push(claudeCodeReadyState.blocked);
  const claudeCodeConfiguredReady = claudeCodeReadyState.ready;
  // A project whose shell cannot run here can still chat, so a person with no model yet connects one all the same.
  // `omega init` writes such a project on Windows without Docker, and setup used to end there before any question.
  const connects = !json && interactive &&
    (args.includes("--add") || args.includes("--force") || namedClaudeCode || (ready.length === 0 && !claudeCodeConfiguredReady));
  if (sandboxBlock !== undefined && !connects) {
    if (json) {
      const receipt = buildSetupChatOnboardingReceipt({ ready, workspaceRoot, projectId, env, sandboxBlock });
      writeOut(io, `${JSON.stringify({ setupOnboarding: receipt })}\n`);
    } else {
      writeOut(io, formatSetupSandboxBlock(sandboxBlock, interactive ? "Shell commands are refused in this project" : undefined));
      const saved = savedChatCfg.backend === undefined ? undefined : vendorForBackend(savedChatCfg.backend);
      const start = claudeCodeConfiguredReady || ready.some((backend) => backend.backend === saved) ? "omega chat" : ready[0]?.startCommand ?? "omega chat";
      if (interactive) writeOut(io, `  A model is connected, so you can still chat, without shell commands: ${start}\n`);
    }
    return !json && interactive ? 0 : 1; // a person here has a model (else `connects`) and can chat; scripts keep the 1
  }
  const connected = (code: number, backend?: string): number => {
    if (code === 0) io.onConnected?.(backend);
    if (code === 0 && sandboxBlock !== undefined) {
      writeOut(io, `Shell commands are refused in this project: ${sandboxBlock.project.file} sets a ${sandboxBlock.project.mode} sandbox with ` +
        `network "${sandboxBlock.project.network}", which this computer cannot run. The chat answers without them. How to change it: omega doctor sandbox\n`);
    }
    return code;
  };

  if (namedClaudeCode) {
    const makeDefault = args.includes("--default") || args.includes("--set-default");
    return await emitSetupTelemetry(
      connected(await runSetupClaudeCode(io, store, env, workspaceRoot, makeDefault, args), CLAUDE_CODE_BACKEND),
      "claude-code"
    );
  } const failClosedReason = setupManagedFailClosedReason(env); if (failClosedReason !== undefined) return writeSetupManagedPolicyBlock(io, { reason: failClosedReason }, { json, workspaceRoot, projectId, env });

  // 1. Already configured?
  if (!json && isUnusedClaudeToken("anthropic", config.credentials.anthropic?.authMode)) {
    writeOut(io, `Not used: ${UNUSED_CLAUDE_TOKEN_REASON}\n\n`);
  }
  if (json) {
    const policyBlock = ready.length === 0 && blockedReady.length > 0 ? { reason: blockedReady.map((b) => `${b.backend} (${b.model}): ${b.reason}`).join("; "), blockedBackends: blockedReady } : undefined; const receipt = buildSetupChatOnboardingReceipt({
      ready,
      workspaceRoot,
      projectId,
      env, ...(policyBlock !== undefined ? { managedPolicyBlock: policyBlock } : {})
    });
    writeOut(io, `${JSON.stringify({ setupOnboarding: receipt })}\n`);
    return policyBlock !== undefined ? 1 : 0;
  }
  for (const blocked of blockedReady) writeOut(io, `✗ Blocked by managed policy: ${blocked.backend} (${blocked.model}) — ${maskEchoedSpan(blocked.reason)}\n`); const readyLabels = ready.map((backend) => backend.label);
  if (readyLabels.length === 0 && claudeCodeConfiguredReady) {
    const model = claudeCodeReadyState.model;
    writeOut(io, "✓ Ready to chat with: claude-code (local Claude Code CLI).\n");
    writeOut(io, `Ready. Model: ${model} (change with /model). Next: omega chat\n`);
    if (!args.includes("--add") && !args.includes("--force")) {
      return 0;
    }
  }
  const detectedReusables: readonly ReusableLoginEntry[] =
    interactive && askedVendor === undefined && !claudeCodeConfiguredReady
      ? detectReusableLoginEntries({
          ...(env.HOME?.trim() || env.USERPROFILE?.trim() ? { home: env.HOME?.trim() || env.USERPROFILE?.trim() } : {}),
          ...(env.CODEX_HOME?.trim() ? { codexHome: env.CODEX_HOME.trim() } : {}),
          ...(env.CLAUDE_CONFIG_DIR?.trim() ? { claudeConfigDir: env.CLAUDE_CONFIG_DIR.trim() } : {}),
          env
        })
      : [];
  if (readyLabels.length > 0) {
    const receipt = buildSetupChatOnboardingReceipt({
      ready,
      workspaceRoot,
      projectId,
      env,
      ...(sandboxBlock === undefined ? {} : { sandboxBlock })
    });
    writeOut(io, receipt.status === "ready"
      ? `✓ Ready to chat with: ${readyLabels.join(", ")}.\n`
      : `✓ Credentials ready for: ${readyLabels.join(", ")}.\n`);
    const savedBackend = loadChatConfig(workspaceRoot, env).backend; // the backend a bare `omega chat` uses
    const savedVendor = savedBackend === undefined ? undefined : vendorForBackend(savedBackend);
    const first = ready.find((backend) => backend.backend === savedVendor) ?? ready[0];
    if (first !== undefined) {
      const stored = first.source === "stored" ? config.credentials[first.backend] : undefined; writeOut(io, setupReadyLine(first.backend, workspaceRoot, env, first.source === "stored" ? stored?.authMode : "apiKey", stored === undefined || canChatOn(first.backend, stored, env)));
    }
    if (verbose) writeOut(io, formatSetupChatOnboardingReceipt(receipt));
    // Detection of a usable backend is success; the wizard does not force changes.
    if (!args.includes("--add") && !args.includes("--force")) {
      return 0;
    }
  } else if (blockedReady.length > 0 && (askedVendor !== undefined || !interactive)) { writeOut(io, "Nothing saved.\n"); return 1; }
  else if (!picks && interactive && askedVendor === undefined && !claudeCodeConfiguredReady) {
    // No allowed backend is configured yet — guide the user through connecting one.
    // (When only policy-blocked backends were detected above, they were already reported.)
    // Keep line count aligned with doc citations.
    if (detectedReusables.length > 0) {
      writeOut(io, `${reusableLoginDetectedNotice(detectedReusables[0]!)}. Type "reuse" to use it (or press Enter to skip).\n`);
    }
    writeOut(io, "No model backend is configured yet. Ways to connect:\n");
    writeOut(io, "  • API key: choose a vendor below and paste a key.\n");
    writeOut(io, "  • Claude subscription (Pro / Max): type `claude oauth` or `claude-code` (runs your local Claude Code CLI — no token stored by Omega), or run `omega login --reuse`.\n");
    writeOut(io, `  • Subscription / OAuth: ${CONNECT_OAUTH_VENDORS.join(", ")} (choose one below and press Enter, or run \`omega login <vendor> --oauth\`).\n`);
    writeOut(io, "  • Anthropic Console API key (`omega login claude`).\n");
    writeOut(io, "  • Codex / OpenCode local login reuse: `omega login openai --reuse` or `omega login opencode --reuse`.\n");
    writeOut(io, "  • Future AGI AI Gateway: `omega login --api-key <key> --gateway-url <url>`.\n");
    writeOut(io, `  • API-key vendors: ${SETUP_VENDOR_SUMMARY}.\n`);
    writeOut(io, `  • Local model servers, no key needed: ${SETUP_LOCAL_SERVER_SUMMARY} (omega chat --backend ollama).\n\n`);
  }

  // 2. Guided API-key store (the GA path). Non-interactive without a prompt → a short pointer;
  //    the full machine receipt stays behind `omega setup --json`.
  if (!interactive) {
    if (namedVendor !== undefined) return setupVendorWithoutTerminal(io, namedVendor, args); // --provider: exit 2 naming omega login, or a local server's start
    writeOut(io, "omega setup is interactive — run it in a terminal.\n");
    writeOut(io, "Non-interactive: omega login <vendor> --api-key --key <key>, then omega chat --backend <vendor>.\n");
    writeOut(io, `Vendors: ${API_KEY_VENDORS.join(", ")}. ${localServerLine()}\n`);
    writeOut(io, "Details: omega setup --json\n");
    return 0;
  }
  const prompt = io.prompt ?? readLine;

  // A mistake at the terminal is said and asked again; leaving after one keeps its exit code (connect/setup-answers.ts).
  let mistakes = 0;
  let mistakeCode: number | undefined;
  let vendorToKey = askedVendor;
  const askAgain = (code: number, sameVendor?: ConnectVendor): boolean => {
    if (code === 0 || code === 130) return false;
    mistakes += 1;
    mistakeCode = code;
    vendorToKey = namedVendor ?? sameVendor;
    return mistakes < SETUP_ANSWER_LIMIT;
  };
  if (io.prompt === undefined && !process.stdout.isTTY && process.stderr.isTTY) process.stderr.write(SETUP_OUTPUT_REDIRECTED_NOTE);
  if (vendorToKey === undefined && !picks) writeOut(io, SETUP_FIRST_QUESTION_NOTE);
  const askWay = picks ? await setupWays({ env, store, workspaceRoot, args, detected: detectedReusables, ...(io.fetch !== undefined ? { fetch: io.fetch } : {}) }) : undefined;
  if (askWay !== undefined) io = { ...io, stdout: askWay.stdout };
  try {
    for (;;) {
      const way = await askWay?.ask(vendorToKey);
      if (way?.kind === "stopped") throw new PromptInterruptedError("SIGINT");
      if (way !== undefined && way.kind !== "leave" && way.kind !== "key") {
        const code = await connectPickedWay(way, { io, store, env, workspaceRoot, makeDefault: args.includes("--default") || args.includes("--set-default"), args, prompt });
        if (askAgain(code)) continue;
        return connected(code, backendOfWay(way));
      }
      const picked = way?.kind === "key" ? way : undefined;
      const which = way?.kind === "leave" ? "" : picked?.vendor ?? vendorToKey ?? await prompt("Configure which? [claude-code/anthropic/openai/xai/opencode/google/ollama/… or '<vendor> oauth', skip]: "); // --provider names it, or the key before was refused
      const chosenRaw = which.trim();
      if (chosenRaw.length === 0 || /^(?:skip|none|q|quit)$/iu.test(chosenRaw)) {
        writeOut(io, mistakeCode === undefined ? "Skipped. You can run `omega setup` again any time.\n" : "Nothing set up. You can run `omega setup` again any time.\n");
        return mistakeCode ?? (blockedReady.length > 0 ? 1 : 0);
      }
      if (vendorToKey === undefined && looksLikePastedCredential(chosenRaw)) {
        writeOut(io, "That looks like an API key — choose a provider name first (the next prompt hides your key).\n");
        if (askAgain(2)) continue;
        return 2;
      }
      const makeDefault = args.includes("--default") || args.includes("--set-default");
      if (vendorToKey === undefined && detectedReusables.length > 0 && /^(?:reuse|y|yes)$/iu.test(chosenRaw)) {
        const firstReuse = detectedReusables[0]!.vendor;
        const code = firstReuse === "claude-code"
          ? await runSetupClaudeCode(io, store, env, workspaceRoot, makeDefault, args)
          : await authCommand(["login", firstReuse === "github-copilot" ? "--github-copilot" : "--openai", "--reuse"], { ...io, env, store, prompt });
        if (askAgain(code)) continue;
        return connected(code, firstReuse === "codex" ? "openai" : firstReuse);
      }
      if (isClaudeCodeAnswer(chosenRaw)) {
        const code = await runSetupClaudeCode(io, store, env, workspaceRoot, makeDefault, args);
        if (askAgain(code)) continue;
        return connected(code, CLAUDE_CODE_BACKEND);
      }
      const wantsInlineOAuth = args.includes("--oauth") || /\s+(?:--)?oauth$/iu.test(chosenRaw);
      const vendorToken = chosenRaw.replace(/\s+(?:--)?oauth$/iu, "").trim();
      const vendor = vendorToKey ?? setupAnswerVendor(vendorToken);
      if (vendor === undefined) {
        (io.stderr ?? io.stdout).write(unknownSetupAnswer(chosenRaw));
        if (askAgain(2)) continue;
        return 2;
      }
      if (wantsInlineOAuth) {
        const code = vendor === "anthropic"
          ? await runSetupClaudeCode(io, store, env, workspaceRoot, makeDefault, args)
          : await runSetupOAuth(io, store, vendor, args, env, workspaceRoot, makeDefault, prompt);
        if (namedVendor === undefined && !args.includes("--oauth") && askAgain(code)) continue;
        return connected(code, vendor === "anthropic" ? CLAUDE_CODE_BACKEND : vendor);
      }

      // A local server answers with no key; a key is stored only for one that asks for it.
      const keyless = LOCAL_SERVER_VENDORS.includes(vendor);
      const targetModel = setupTargetModelForVendor(vendor, workspaceRoot, env, "apiKey");
      const setupClientId = valueAfter(args, "--client-id");
      const allowEnterOAuth = namedVendor === undefined && hasUsableOAuthClient(vendor, { env, ...(setupClientId !== undefined ? { clientId: setupClientId } : {}) });
      const apiKeyBlocked = keyless ? undefined : setupBackendPolicyBlock(env, targetModel, vendor);
      if (apiKeyBlocked !== undefined && (!allowEnterOAuth || setupBackendPolicyBlock(env, setupTargetModelForVendor(vendor, workspaceRoot, env, "oauth"), vendor) !== undefined)) {
        writeOut(io, apiKeyBlocked);
        return 1;
      }
      const keyPrompt = keyless
        ? `${vendor} is a local model server and needs no key. Paste one only if your server asks for it, else press Enter: `
        : allowEnterOAuth
          ? `Paste your ${vendor} API key (input hidden), or press Enter for OAuth sign-in: `
          : `Paste your ${vendor} API key (input hidden): `;
      if (!keyless && picked === undefined) writeOut(io, setupKeyNote(vendor));
      const key = picked?.key ?? pastedApiKey(keyless || allowEnterOAuth ? await prompt(keyPrompt, { masked: true }) : await askForKey(prompt, keyPrompt)), incomplete = key.length === 0 ? undefined : incompleteApiKeyReason(vendor, key); if (incomplete !== undefined) { (io.stderr ?? io.stdout).write(`${incomplete} Nothing stored.\n`); if (askAgain(1, vendor)) continue; return 1; }
      if (key.length === 0) {
        if (keyless && isLocalServerVendor(vendor)) {
          const code = await saveLocalServerChoice(io, vendor, env, workspaceRoot, makeDefault);
          if (namedVendor === undefined && askAgain(code)) continue;
          return connected(code, vendor);
        }
        if (allowEnterOAuth) {
          try {
            const code = await behindHiddenField(async () => await runSetupOAuth(io, store, vendor, args, env, workspaceRoot, makeDefault, prompt));
            if (askAgain(code)) continue;
            return connected(code, vendor);
          } catch (error) {
            if (!(error instanceof KeyTypedError)) throw error;
            writeOut(io, KEY_TYPED_NOTE); // Enter came a moment before the paste
            if (askAgain(1, vendor)) continue;
            return 1;
          }
        }
        writeOut(io, noSetupKeyEntered());
        if (namedVendor === undefined && askAgain(1)) continue; // --provider asks for that one key only
        return 1;
      }
      const postKeyBlocked = keyless || allowEnterOAuth ? setupBackendPolicyBlock(env, targetModel, vendor) : undefined;
      if (postKeyBlocked !== undefined) {
        writeOut(io, postKeyBlocked);
        return 1;
      }
      const loadedManaged = loadManagedSettings(env);
      if (loadedManaged.failClosed === true) {
        (io.stderr ?? io.stdout).write(
          `Login blocked by managed settings: managed settings failed closed (${loadedManaged.errors.join("; ") || "malformed admin file"}).\n`
        );
        return 2;
      }
      const attemptOrg = valueAfter(args, "--org") ?? env["OMEGA_ORG_ID"]?.trim();
      const managedKeyCheck = checkManagedLoginPolicy(loadedManaged.settings, {
        method: "api-key",
        provider: vendor,
        ...(attemptOrg !== undefined && attemptOrg.length > 0 ? { orgId: attemptOrg } : {})
      });
      if (!managedKeyCheck.allowed) {
        (io.stderr ?? io.stdout).write(`Login blocked by managed settings: ${managedKeyCheck.reason}\n`);
        return 2;
      }
      const verification = await verifyVendorApiKey(vendor, key, { env, ...(io.fetch !== undefined ? { fetch: io.fetch } : {}), ...(interactive ? { whileNew: { say: (line: string) => { closeInteractivePrompt(); writeOut(io, `${line}\n`); } } } : {}) });
      if (verification.status === "rejected") {
        const detail = verification.reason !== undefined ? `: ${maskEchoedSpan(verification.reason)}` : "";
        (io.stderr ?? io.stdout).write(verification.sentence === undefined ? setupKeyRefused(vendor, verification.httpStatus, detail) : `✗ ${verification.sentence}\n`);
        if (askAgain(1, vendor)) continue;
        return 1;
      }
      const credential = { vendor, authMode: "apiKey" as const, secret: new RedactedSecret(key, `${vendor}-apiKey`), source: "manual" as const };
      // An anthropic key over a Claude subscription token an earlier version stored: said, and asked first.
      const overToken = await replaceUnusedClaudeTokenWithApiKey({ out: (text) => writeOut(io, text), err: (text) => writeOut(io, text), prompt }, store, credential, false);
      if (overToken === 1) {
        return 1;
      }
      if (overToken === "none") {
        await store.setCredential(credential);
      }
      // For a person at a terminal. A script gets the one request that checks the key, as before.
      const newest = !interactive || io.prompt !== undefined || picked?.model !== undefined ? undefined : await (await import("./chat/newest-model-of-key.js")).beginWithNewest({ vendor, key, env, fetch: io.fetch });
      // It is remembered in place of Omega's default and not saved as a choice of the person, so that a later default can take its place.
      const defaultModelToSave = picked?.model ?? (newest === undefined ? userDefaultModelForSetup(vendor, env, "apiKey") : defaultModelForVendor(vendor, "apiKey"));
      const defaultUpdated = defaultModelToSave !== undefined && persistDefaultUserChatBackend(chatConfigHome(store.dir, env), vendor, defaultModelToSave, { onlyIfUnset: !makeDefault });
      const refreshed = await store.load();
      const refreshedReady = await detectReadySetupBackends(refreshed, env, store.dir);
      const receipt = buildSetupChatOnboardingReceipt({
        ready: refreshedReady,
        workspaceRoot,
        projectId,
        env
      });
      // A verified key needs no tag (a refused key is never stored); only a key that could not be checked says so.
      const verifyTag = verification.status === "offline"
        ? ` (could not verify — offline: ${verification.reason})`
        : verification.status === "unsupported"
          ? ` (saved unverified — ${verification.reason})`
          : "";
      writeOut(io, `✓ Stored ${vendor} API key${verifyTag}.\n`);
      if (!defaultUpdated && !makeDefault) {
        writeOut(io, `Global default backend unchanged (pass --default to make ${vendor} the default).\n`);
      }
      const price = newest === undefined ? undefined : (await import("./chat/newest-model-of-key.js")).priceOfNewest(vendor, newest, env);
      if (price !== undefined) writeOut(io, `${price}\n`);
      writeOut(io, withoutNext(io, setupReadyLine(vendor, workspaceRoot, env, "apiKey")));
      if (verbose) writeOut(io, formatSetupChatOnboardingReceipt(receipt));
      return connected(0, vendor);
    }
  } catch (error) {
    if (error instanceof PromptInterruptedError) {
      writeOut(io, "Cancelled; nothing stored.\n");
      return error.signal === "SIGINT" ? 130 : mistakeCode ?? 1;
    }
    throw error;
  } finally {
    if (io.prompt === undefined) {
      closeInteractivePrompt();
    }
  }
}

/**
 * The keyless answer in `omega setup` (audit FR-04): ask the local server which models it has, then save
 * `backend` and `model` in the user chat config (`<omega home>/config.json`, which `omega chat` reads when no
 * `--backend` is given) and say what was saved. It used to print "Nothing stored" and save nothing, so the next
 * `omega chat` had no model. A server that is not running, or has no model installed, saves nothing and exits 1.
 */
async function saveLocalServerChoice(
  io: AuthCommandIo,
  vendor: "ollama" | "lmstudio",
  env: NodeJS.ProcessEnv,
  workspaceRoot: string,
  makeDefault = false
): Promise<number> {
  const probe = await probeLocalServer(vendor, { env, ...(io.fetch !== undefined ? { fetch: io.fetch } : {}) });
  const modelEnv = VENDOR_PROFILES[vendor].modelEnv;
  const requested = env[modelEnv]?.trim() || undefined;
  const choice = chooseLocalServerModel(probe, requested, "run `omega setup` again", `set ${modelEnv} to one of those`);
  if (!choice.ok) {
    writeOut(io, `${maskEchoedSpan(choice.reason)} Nothing saved.\n`);
    if (!probe.running) writeOut(io, `Nothing stored. ${maskEchoedSpan(localServerNextStep(vendor))}\n`); // B6 composition: guidance without dropping the failed probe's exit status
    return 1;
  }
  const policy = checkCurrentModelPolicy(env, choice.model, vendor);
  if (!policy.allowed) {
    writeOut(io, `${maskEchoedSpan(policy.reason)} Nothing saved.\n`);
    return 1;
  }
  const count = probe.models.length; // an unlisted answer is not a check: say the model was saved unchecked
  writeOut(io, probe.listed
    ? `${vendor} is running at ${probe.origin} (${count} model${count === 1 ? "" : "s"} installed).\n`
    : `${vendor} answered at ${probe.origin} without a model list, so ${choice.model} is saved without checking that it is installed.\n`);
  const file = userChatConfigPath(env);
  let defaultUpdated = false;
  try {
    withChatConfigFileLock(file, () => {
      const raw = readChatConfigFileForWrite(file);
      const target = Object.hasOwn(raw, "chat") && raw.chat !== undefined && raw.chat !== null && typeof raw.chat === "object" && !Array.isArray(raw.chat)
        ? raw.chat as Record<string, unknown>
        : raw;
      const existingBackend = Object.hasOwn(target, "backend") && typeof target.backend === "string" ? target.backend.trim() : "";
      const sameBackend = existingBackend.toLowerCase() === vendor.toLowerCase();
      if (makeDefault || existingBackend.length === 0 || sameBackend) {
        target.backend = vendor;
        target.model = choice.model;
        writeChatConfigFileAtomicallyWhileLocked(file, raw);
        defaultUpdated = true;
      }
    });
  } catch (error) {
    writeOut(io, `Could not save the choice: ${maskCaughtErrorText(error, error instanceof Error ? error.message : String(error))}\n`);
    return 1;
  }
  if (!defaultUpdated) {
    writeOut(io, `Global default backend unchanged (pass --default to make ${vendor} the default). Start with: omega chat --backend ${vendor} --model ${wordToCopy(choice.model, "MODEL")}\n`);
    return 0;
  }
  const effective = loadChatConfig(workspaceRoot, env);
  if (effective.backend === vendor && effective.model === choice.model) {
    writeOut(io, `Saved: \`omega chat\` now uses ${vendor}/${choice.model} (${file}).\n`);
  } else {
    writeOut(io, `Saved ${vendor}/${choice.model} in ${file}, but ${projectChatConfigPath(workspaceRoot)} chooses ` +
      `${effective.backend ?? "another backend"}${effective.model !== undefined ? `/${effective.model}` : ""} for this project: ` +
      `\`omega chat --backend ${vendor} --model ${wordToCopy(choice.model, "MODEL")}\` uses ${vendor} here.\n`);
  }
  return 0;
}

/**
 * The closing line of a successful `omega setup`: the model the next chat uses, how to change it,
 * and the one command to run. A bare `omega chat` is named only when the chat config (project, then user)
 * already picks this vendor; otherwise `omega chat` would fall back to the offline echo model, so the
 * command names `--backend`, unless the chat cannot run on the stored account (`chats`): `omega chat` says what works.
 * The saved model counts only while the saved backend is this vendor, as in `augmentArgsWithConfig`.
 */
function setupReadyLine(
  vendor: ConnectVendor,
  workspaceRoot: string,
  env: NodeJS.ProcessEnv,
  authMode: Parameters<typeof defaultModelForVendor>[1], chats = true
): string {
  const config = loadChatConfig(workspaceRoot, env);
  const configured = config.backend !== undefined && vendorForBackend(config.backend) === vendor;
  const model = (configured ? config.model?.trim() : undefined)
    || startModel(vendor, authMode, env);
  const next = configured || !chats ? "omega chat" : `omega chat --backend ${vendor}`;
  const ended = defaultModelNotice({ config, vendor, requested: undefined, used: model, standard: defaultModelForVendor(vendor, authMode), interactive: false, env });
  return `${ended !== undefined ? `${ended}\n` : ""}Ready. Model: ${model} (change with /model). Next: ${next}\n`;
}

interface ReadySetupBackend {
  readonly backend: ConnectVendor;
  readonly label: string;
  readonly source: "stored" | "env";
  readonly startCommand: string;
}

type SetupChatOnboardingStatus = "ready" | "project-setup-required" | "credential-required" | "sandbox-blocked" | "policy-blocked";

interface SetupChatOnboardingReceipt {
  readonly protocol: "omega-setup-chat-onboarding/v0";
  readonly command: "omega setup";
  readonly status: SetupChatOnboardingStatus;
  readonly workspace: string;
  readonly project: string;
  readonly configPath: string;
  readonly credentials: {
    readonly status: "ready" | "missing";
    readonly readyBackends: readonly ReadySetupBackend[];
    readonly valuesPrinted: false;
  };
  readonly projectSetup: {
    readonly status: "complete" | "not-complete";
    readonly completedAt?: string;
    readonly source: ".omega/chat.config.json";
  };
  readonly sandbox?: {
    readonly status: "blocked";
    readonly file: string;
    readonly mode: ChatProjectNetworkSandbox["mode"];
    readonly network: ChatProjectNetworkSandbox["network"];
    readonly summary: string;
    readonly reason?: string;
    readonly fix?: string;
  }; readonly managedPolicy?: SetupManagedPolicyReceipt;
  readonly supportedVendors: readonly {
    readonly vendor: ConnectVendor;
    readonly label: string;
    readonly apiKeyEnv: string;
    readonly defaultModel: string;
    readonly aliases: readonly string[];
  }[];
  readonly setupContract: {
    readonly cockpit: typeof CHAT_SETUP_NOW_COMMAND;
    readonly start: typeof CHAT_SETUP_NEXT_COMMAND;
    readonly dryRun: typeof CHAT_SETUP_ANSWER_FILE_DRY_RUN_COMMAND;
    readonly apply: typeof CHAT_SETUP_ANSWER_FILE_APPLY_COMMAND;
    readonly progress: typeof CHAT_SETUP_PROGRESS_COMMAND;
    readonly verify: typeof CHAT_SETUP_VERIFY_COMMAND;
    readonly smoke: typeof CHAT_SETUP_SMOKE_COMMAND;
    readonly startChat?: string;
    readonly sequence: readonly string[];
  };
  readonly firstRun: {
    readonly status: SetupChatOnboardingStatus;
    readonly exactNext: string;
    readonly guidedPath: readonly string[];
    readonly headlessPath: readonly string[];
    readonly insideChat: {
      readonly cockpit: typeof CHAT_SETUP_NOW_COMMAND;
      readonly setup: "/setup wizard";
      readonly verify: typeof CHAT_SETUP_VERIFY_COMMAND;
      readonly smoke: typeof CHAT_SETUP_SMOKE_COMMAND;
    };
    readonly boundary: "receipt-only; no commands are run; secrets are never printed";
  };
  readonly next: string;
  readonly safety: {
    readonly receiptOnly: true;
    readonly storesCredentialOnlyWhenPrompted: true;
    readonly projectConfigWritesByDefault: false;
    readonly projectConfigWriteRequiresWizardOrApply: true;
    readonly printsSecrets: false;
    readonly startsServer: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
  };
}

async function detectReadySetupBackends(
  config: Awaited<ReturnType<OmegaConnectStore["load"]>>,
  env: NodeJS.ProcessEnv,
  storeDir?: string
): Promise<readonly ReadySetupBackend[]> {
  const ready: ReadySetupBackend[] = [];
  const providerStore = env["OMEGA_PROVIDERS_FILE"]?.trim()
    ? new OmegaProviderStore({ env })
    : storeDir !== undefined
      ? new OmegaProviderStore({ env, dir: storeDir })
      : new OmegaProviderStore({ env });
  for (const vendor of VENDORS) {
    const stored = config.credentials[vendor];
    // A quarantined Claude subscription token is never sent, so it is not ready.
    const cred = isUnusedClaudeToken(vendor, stored?.authMode) ? undefined : stored;
    if (cred !== undefined) {
      ready.push({
        backend: vendor,
        label: `${vendor} (${cred.authMode}, stored)`,
        source: "stored",
        startCommand: `omega chat --backend ${vendor}`
      });
      continue;
    }
    const accounts = (await providerStore.accountsFor(vendor).catch(() => [])).filter((a) => (Object.hasOwn(a, "provenance") ? a.provenance : undefined) !== "connect-v1");
    if (accounts.length > 0) {
      ready.push({
        backend: vendor,
        label: `${vendor} (apiKey, stored account)`,
        source: "stored",
        startCommand: `omega chat --backend ${vendor}`
      });
      continue;
    }
    const authId = normalizeProviderId(vendor);
    const keyringCred = authId !== undefined ? getProviderCredential(authId, env) : undefined;
    if (keyringCred !== undefined && !isUnusedClaudeToken(vendor, keyringCred.authMethod === "oauth_pkce" || keyringCred.authMethod === "oauth_device" ? "oauth" : "apiKey")) {
      ready.push({
        backend: vendor,
        label: `${vendor} (${keyringCred.authMethod}, stored)`,
        source: "stored",
        startCommand: `omega chat --backend ${vendor}`
      });
      continue;
    }
    const envKey = vendorEnvApiKey(vendor, env);
    if (envKey !== undefined) {
      ready.push({
        backend: vendor,
        label: `${vendor} (apiKey via ${envKey.envVar}${envKey.shared === true ? ", if it is a Gemini key" : ""})`,
        source: "env",
        startCommand: `omega chat --backend ${vendor}`
      });
    }
  }
  const shared = (backend: ReadySetupBackend): boolean => backend.source === "env" && vendorEnvApiKey(backend.backend, env)?.shared === true; return [...ready.filter((backend) => !shared(backend)), ...ready.filter(shared)]; // GOOGLE_API_KEY last
}

function buildSetupChatOnboardingReceipt(input: {
  readonly ready: readonly ReadySetupBackend[];
  readonly workspaceRoot: string;
  readonly projectId: string;
  readonly env: NodeJS.ProcessEnv;
  readonly sandboxBlock?: SetupSandboxBlock; readonly managedPolicyBlock?: SetupManagedPolicyBlock;
}): SetupChatOnboardingReceipt {
  const config = loadChatConfig(input.workspaceRoot, input.env);
  const completedAt = config.setup?.completedAt?.trim();
  const projectComplete = completedAt !== undefined && completedAt.length > 0;
  const credentialReady = input.ready.length > 0;
  const startChat = input.ready[0]?.startCommand;
  const chatStart = startChat ?? "omega chat --backend anthropic";
  const status = input.sandboxBlock !== undefined
    ? "sandbox-blocked"
    : input.managedPolicyBlock !== undefined ? "policy-blocked" : credentialReady
      ? projectComplete ? "ready" : "project-setup-required"
      : "credential-required";
  const sequence = [
    CHAT_SETUP_NOW_COMMAND,
    CHAT_SETUP_NEXT_COMMAND,
    CHAT_SETUP_ANSWER_FILE_DRY_RUN_COMMAND,
    CHAT_SETUP_ANSWER_FILE_APPLY_COMMAND,
    CHAT_SETUP_PROGRESS_COMMAND,
    CHAT_SETUP_VERIFY_COMMAND,
    CHAT_SETUP_SMOKE_COMMAND,
    ...(startChat !== undefined ? [startChat] : [])
  ];
  return {
    protocol: "omega-setup-chat-onboarding/v0",
    command: "omega setup",
    status,
    workspace: input.workspaceRoot,
    project: input.projectId,
    configPath: projectChatConfigPath(input.workspaceRoot),
    credentials: {
      status: credentialReady ? "ready" : "missing",
      readyBackends: input.ready,
      valuesPrinted: false
    },
    projectSetup: {
      status: projectComplete ? "complete" : "not-complete",
      ...(projectComplete ? { completedAt } : {}),
      source: ".omega/chat.config.json"
    },
    ...(input.sandboxBlock === undefined ? {} : {
      sandbox: {
        status: "blocked" as const,
        file: input.sandboxBlock.project.file,
        mode: input.sandboxBlock.project.mode,
        network: input.sandboxBlock.project.network,
        summary: input.sandboxBlock.summary,
        ...(input.sandboxBlock.reason === undefined ? {} : { reason: input.sandboxBlock.reason }),
        ...(input.sandboxBlock.fix === undefined ? {} : { fix: input.sandboxBlock.fix })
      }
    }), ...(input.managedPolicyBlock === undefined ? {} : { managedPolicy: buildSetupManagedPolicyReceipt(input.managedPolicyBlock) }),
    supportedVendors: VENDORS.map((vendor) => ({
      vendor,
      label: VENDOR_PROFILES[vendor].label,
      apiKeyEnv: API_KEY_ENV[vendor],
      defaultModel: DEFAULT_MODELS[vendor],
      aliases: VENDOR_PROFILES[vendor].aliases ?? []
    })),
    setupContract: {
      cockpit: CHAT_SETUP_NOW_COMMAND,
      start: CHAT_SETUP_NEXT_COMMAND,
      dryRun: CHAT_SETUP_ANSWER_FILE_DRY_RUN_COMMAND,
      apply: CHAT_SETUP_ANSWER_FILE_APPLY_COMMAND,
      progress: CHAT_SETUP_PROGRESS_COMMAND,
      verify: CHAT_SETUP_VERIFY_COMMAND,
      smoke: CHAT_SETUP_SMOKE_COMMAND,
      ...(startChat !== undefined ? { startChat } : {}),
      sequence
    },
    firstRun: {
      status,
      exactNext: input.sandboxBlock !== undefined
        ? "omega doctor sandbox"
        : input.managedPolicyBlock !== undefined ? "check managed settings or choose an allowed model/provider" : credentialReady
          ? startChat ?? "omega chat"
          : "omega login anthropic --api-key",
      guidedPath: buildTopLevelSetupGuidedPath(status, chatStart),
      headlessPath: [
        TOP_LEVEL_SETUP_DRY_RUN_COMMAND,
        TOP_LEVEL_SETUP_APPLY_COMMAND,
        startChat ?? "omega chat"
      ],
      insideChat: {
        cockpit: CHAT_SETUP_NOW_COMMAND,
        setup: "/setup wizard",
        verify: CHAT_SETUP_VERIFY_COMMAND,
        smoke: CHAT_SETUP_SMOKE_COMMAND
      },
      boundary: "receipt-only; no commands are run; secrets are never printed"
    },
    next: input.sandboxBlock !== undefined
      ? "omega doctor sandbox"
      : input.managedPolicyBlock !== undefined ? "check managed settings or choose an allowed model/provider" : credentialReady
        ? projectComplete
          ? startChat ?? "omega chat"
          : CHAT_SETUP_NOW_COMMAND
        : "omega login anthropic --api-key",
    safety: {
      receiptOnly: true,
      storesCredentialOnlyWhenPrompted: true,
      projectConfigWritesByDefault: false,
      projectConfigWriteRequiresWizardOrApply: true,
      printsSecrets: false,
      startsServer: false,
      liveNetwork: false,
      modelTurn: false
    }
  };
}

function buildTopLevelSetupGuidedPath(
  status: SetupChatOnboardingStatus,
  chatStart: string
): readonly string[] {
  if (status === "ready") {
    return [chatStart];
  }
  if (status === "project-setup-required") {
    return [
      chatStart,
      "/setup wizard",
      CHAT_SETUP_VERIFY_COMMAND,
      CHAT_SETUP_SMOKE_COMMAND
    ];
  }
  if (status === "sandbox-blocked") {
    return ["omega doctor sandbox"];
  } if (status === "policy-blocked") return ["check managed settings or choose an allowed model/provider"];
  return [
    "omega login anthropic --api-key",
    chatStart,
    "/setup wizard",
    CHAT_SETUP_VERIFY_COMMAND,
    CHAT_SETUP_SMOKE_COMMAND
  ];
}

function formatSetupChatOnboardingReceipt(receipt: SetupChatOnboardingReceipt): string {
  const credentialLine = receipt.credentials.readyBackends.length > 0
    ? receipt.credentials.readyBackends.map((backend) => backend.label).join(", ")
    : "missing";
  const startChat = receipt.setupContract.startChat ?? "omega chat";
  return [
    "",
    "chat setup contract:",
    `  credentials   ${credentialLine}`,
    `  vendors       ${SETUP_VENDOR_SUMMARY}`,
    `  local, no key ${SETUP_LOCAL_SERVER_SUMMARY}`,
    `  project setup ${receipt.projectSetup.status}${receipt.projectSetup.completedAt !== undefined ? ` (${receipt.projectSetup.completedAt})` : ""}`,
    "  first run:",
    `    do first      ${receipt.firstRun.exactNext}`,
    `    guided path   ${receipt.firstRun.guidedPath.join(" -> ")}`,
    `    headless      ${receipt.firstRun.headlessPath.join(" -> ")}`,
    `    inside chat   ${receipt.firstRun.insideChat.cockpit} | ${receipt.firstRun.insideChat.setup} | ${receipt.firstRun.insideChat.verify} | ${receipt.firstRun.insideChat.smoke}`,
    `    boundary      ${receipt.firstRun.boundary}`,
    `  cockpit       ${receipt.setupContract.cockpit}`,
    `  setup path    ${receipt.setupContract.start} -> ${receipt.setupContract.dryRun} -> ${receipt.setupContract.apply} -> ${receipt.setupContract.verify} -> ${receipt.setupContract.smoke}`,
    `  start chat    ${startChat}`,
    `  next          ${receipt.next}`,
    "  safety        no project config write unless /setup wizard confirms or /setup apply uses --yes; do not put secret values in setup answers",
    ""
  ].join("\n");
}

function setupHelp(): string {
  return [
    "omega setup [--provider <vendor>] [--add] [--force]",
    "omega setup --answers <json-or-file> --dry-run --check [--json]",
    "omega setup --answers <json-or-file> --dry-run --check --smoke [--json]",
    "omega setup --answers <json-or-file> --dry-run --check --smoke --live [--json]",
    "omega setup --answers <json-or-file> --apply --check [--smoke] [--live] [--yes] [--json]",
    "",
    "Guided first-run: detects a usable chat backend (stored credential or API-key env var) and,",
    "if none exists, guides you to store an API key. Use --add to configure another backend even",
    "when one is already ready. It ends with the model the chat uses and the command to start it;",
    "--verbose also prints the chat setup contract (the same receipt --json gives as setupOnboarding).",
    "",
    "--provider <vendor> sets up that vendor: one whose key is stored or set is reported ready, and in",
    `a terminal setup otherwise asks for its key straight away (${localServerVendorsText()} need none). With no`,
    `terminal, ${localServerVendorsText()} exit 0 with nothing stored, a ready vendor exits 0, and any other`,
    "vendor exits 2 naming omega login <vendor> --api-key --key <key>, as every vendor that needs a key",
    `does with --add or --force; with either, ${localServerVendorsText()} exit 2 naming how to start their`,
    "server. Before all of this, --json and the headless flags refuse --provider with exit 2, naming the",
    "answers' backend.",
    "",
    `Supported API-key vendors: ${SETUP_VENDOR_SUMMARY}.`,
    localServerLine(),
    "",
    "Headless project setup: --answers accepts either a JSON object or a path to a JSON file using",
    "the chat config shape. --dry-run prints the proposed non-secret .omega/chat.config.json diff;",
    "--check also runs readiness/safety verification. --apply/--write writes only after required",
    "checks pass and the write is confirmed (or --yes is supplied). --smoke adds credential/MCP",
    "posture checks without model calls or secret output; --live adds one explicit provider call.",
    "A backend that is neither a catalog backend nor a registered custom provider fails --check and",
    "--apply (exit 1) before anything is verified or written.",
    "",
    "Claude: `omega login claude` opens the Anthropic Console to create an API key (metered); `omega login --reuse`",
    "or `omega login claude --oauth` connects your local Claude Code CLI (`omega chat --backend claude-code`). The offline echo model needs no setup.",
    ""
  ].join("\n");
}

interface HeadlessSetupReceipt {
  readonly protocol: "omega-setup-bootstrap/v0";
  readonly ok: boolean;
  readonly writes: boolean;
  readonly workspace: string;
  readonly project: string;
  readonly answersSource?: string;
  readonly plan: ChatSetupPlan;
  readonly verify?: ChatSetupVerify;
  readonly smoke?: ChatSetupSmoke;
  readonly applied?: HeadlessSetupApplyReceipt;
  readonly next: string;
}

interface HeadlessSetupApplyReceipt {
  readonly protocol: "omega-setup-apply/v0";
  readonly ok: boolean;
  readonly wrote: boolean;
  readonly file: string;
  readonly reason?: string;
  readonly config?: ChatConfig;
}

function isHeadlessSetupCommand(args: readonly string[]): boolean {
  return args.includes("--answers") || args.includes("--dry-run") || args.includes("--check") || args.includes("--smoke") || args.includes("--live") || args.includes("--model-smoke") || args.includes("--apply") || args.includes("--write");
}

async function runHeadlessChatSetup(args: readonly string[], io: AuthCommandIo): Promise<number> {
  const json = args.includes("--json");
  const check = args.includes("--check");
  const liveModelSmokeRequested = args.includes("--live") || args.includes("--model-smoke");
  const smokeRequested = args.includes("--smoke") || liveModelSmokeRequested;
  const dryRun = args.includes("--dry-run");
  const apply = args.includes("--apply") || args.includes("--write");
  const workspaceRoot = path.resolve(io.workspaceRoot ?? process.cwd());
  const projectId = path.basename(workspaceRoot) || "workspace";
  const env = io.env ?? process.env;
  const sandboxBlock = setupSandboxBlock(workspaceRoot, io.sandboxNetworkHost);
  if (sandboxBlock !== undefined) {
    const sandbox = {
      status: "blocked" as const,
      file: sandboxBlock.project.file,
      mode: sandboxBlock.project.mode,
      network: sandboxBlock.project.network,
      summary: sandboxBlock.summary,
      ...(sandboxBlock.reason === undefined ? {} : { reason: sandboxBlock.reason }),
      ...(sandboxBlock.fix === undefined ? {} : { fix: sandboxBlock.fix })
    };
    if (json) {
      writeOut(io, `${JSON.stringify({ setupBootstrap: {
        ok: false,
        writes: false,
        workspace: workspaceRoot,
        project: projectId,
        reason: "sandbox_blocked",
        sandbox,
        next: "omega doctor sandbox"
      } })}\n`);
    } else {
      writeOut(io, formatSetupSandboxBlock(sandboxBlock));
    }
    return 1;
  } const headlessFailClosed = writeHeadlessFailClosed(io, env, { json, workspaceRoot, projectId }); if (headlessFailClosed !== undefined) return headlessFailClosed;
  if (dryRun && apply) {
    writeOut(io, json
      ? `${JSON.stringify({ setupBootstrap: { ok: false, reason: "choose_dry_run_or_apply", next: "omega setup --answers <json-or-file> --dry-run --check" } })}\n`
      : "Choose either --dry-run or --apply, not both.\n");
    return 1;
  }
  if (!dryRun && !apply) {
    writeOut(io, json
      ? `${JSON.stringify({ setupBootstrap: { ok: false, reason: "headless_setup_requires_dry_run_or_apply", next: "omega setup --answers <json-or-file> --dry-run --check" } })}\n`
      : "Headless setup requires --dry-run for preview or --apply/--write for an explicit write.\n");
    return 1;
  }
  const answersResult = readHeadlessSetupAnswers(args, workspaceRoot);
  if (!answersResult.ok) {
    writeOut(io, json
      ? `${JSON.stringify({ setupBootstrap: { ok: false, reason: maskEchoedField(answersResult.reason) } })}\n`
      : `omega setup: ${maskEchoedSpan(answersResult.reason)}\n`);
    return 1;
  }
  const existingConfig = loadChatConfig(workspaceRoot, env);
  const config = mergeChatConfig(existingConfig, answersResult.config);
  const backend = config.backend ?? "echo";
  // Chat cannot resolve a backend that is neither in the provider catalog nor a registered custom
  // provider, so the check fails here, before verify or apply can pass it and write it to config.
  if ((check || apply) && !isKnownSetupBackend(backend, env)) {
    const next = `choose a catalog backend (${chatProviderBackendChoices().join(", ")}) or register a custom provider in ${customProvidersPath(env)}`;
    writeOut(io, json
      ? `${JSON.stringify({ setupBootstrap: { ok: false, writes: false, reason: "unknown_backend", backend, next } })}\n`
      : `omega setup: unknown backend ${maskEchoedSpan(backend)}: it is neither a catalog backend nor a registered custom provider; nothing was written.\n  next: ${next}\n`);
    return 1;
  }
  const model = config.model ?? defaultSetupModel(backend); const resolvedTarget = resolveSetupBackendAndModel(backend, config.model); const headlessPolicyCode = (check || apply || smokeRequested || liveModelSmokeRequested) ? writeHeadlessModelPolicyBlock(io, env, { json, backend: resolvedTarget.backend, model: resolvedTarget.model }) : undefined; if (headlessPolicyCode !== undefined) return headlessPolicyCode;
  const hasMcpServers = (config.mcpServers?.length ?? 0) > 0;
  const plan = buildChatSetupPlan({
    workspaceRoot,
    projectId,
    config,
    backend,
    model,
    maxRetries: config.maxRetries ?? 2,
    plain: config.plain ?? false,
    learningEnabled: config.learning ?? true,
    preactionDeny: config.preactionDeny ?? false,
    tokenBudget: config.tokenBudget,
    costBudgetUsd: config.costBudgetUsd,
    hasMcpServers
  });
  const sandbox = new LocalSandbox(chatSandboxPolicy(workspaceRoot));
  const storedCredentialBackends = await storedCredentialBackendsForSetup(io, env);
  const liveModelSmoke = liveModelSmokeRequested
    ? await standaloneLiveModelSmokeCheck({ backend, model, env, io })
    : undefined;
  const shouldVerify = check || apply;
  let verify = shouldVerify
    ? await buildChatSetupVerify({
        workspaceRoot,
        projectId,
        config: plan.proposedConfig,
        backend: plan.proposedConfig.backend ?? backend,
        model: plan.proposedConfig.model ?? model,
        hasMcpServers,
        mcpNotes: [],
        mcpToolCount: config.mcpServers?.length ?? 0,
        env,
        storedCredentialBackends,
        sandboxReadFile: (target) => sandbox.readFile(target)
      })
    : undefined;
  let smoke = smokeRequested
    ? await buildChatSetupSmoke({
        workspaceRoot,
        projectId,
        config: plan.proposedConfig,
        backend: plan.proposedConfig.backend ?? backend,
        model: plan.proposedConfig.model ?? model,
        hasMcpServers,
        mcpNotes: [],
        mcpToolCount: config.mcpServers?.length ?? 0,
        env,
        storedCredentialBackends,
        ...(liveModelSmoke !== undefined ? { liveModelSmoke } : {}),
        sandboxReadFile: (target) => sandbox.readFile(target)
      })
    : undefined;
  let applied: HeadlessSetupApplyReceipt | undefined;
  if (apply) {
    const file = projectChatConfigPath(workspaceRoot);
    if (verify !== undefined && !verify.ok) {
      applied = {
        protocol: "omega-setup-apply/v0",
        ok: false,
        wrote: false,
        file,
        reason: "required_setup_verification_failed"
      };
    } else if (smoke !== undefined && !smoke.ok) {
      applied = {
        protocol: "omega-setup-apply/v0",
        ok: false,
        wrote: false,
        file,
        reason: "required_setup_smoke_failed"
      };
    } else {
      const confirmed = await confirmHeadlessSetupApply(args, io, file);
      if (!confirmed) {
        applied = {
          protocol: "omega-setup-apply/v0",
          ok: false,
          wrote: false,
          file,
          reason: "setup_apply_not_confirmed"
        };
      } else {
        const appliedConfig = materializeSetupApplyConfig(plan.proposedConfig, projectId);
        writeProjectChatConfig(workspaceRoot, appliedConfig);
        verify = await buildChatSetupVerify({
          workspaceRoot,
          projectId,
          config: appliedConfig,
          backend: appliedConfig.backend ?? backend,
          model: appliedConfig.model ?? model,
          hasMcpServers,
          mcpNotes: [],
          mcpToolCount: config.mcpServers?.length ?? 0,
          env,
          storedCredentialBackends,
          sandboxReadFile: (target) => sandbox.readFile(target)
        });
        if (smokeRequested) {
          smoke = await buildChatSetupSmoke({
            workspaceRoot,
            projectId,
            config: appliedConfig,
            backend: appliedConfig.backend ?? backend,
            model: appliedConfig.model ?? model,
            hasMcpServers,
            mcpNotes: [],
            mcpToolCount: config.mcpServers?.length ?? 0,
            env,
            storedCredentialBackends,
            ...(liveModelSmoke !== undefined ? { liveModelSmoke } : {}),
            sandboxReadFile: (target) => sandbox.readFile(target)
          });
        }
        applied = {
          protocol: "omega-setup-apply/v0",
          ok: true,
          wrote: true,
          file,
          config: appliedConfig
        };
      }
    }
  }
  const receipt: HeadlessSetupReceipt = {
    protocol: "omega-setup-bootstrap/v0",
    ok: apply ? applied?.ok === true : (plan.ok && (verify?.ok ?? true) && (smoke?.ok ?? true)),
    writes: applied?.wrote === true,
    workspace: workspaceRoot,
    project: projectId,
    ...(answersResult.source !== undefined ? { answersSource: answersResult.source } : {}),
    plan,
    ...(verify !== undefined ? { verify } : {}),
    ...(smoke !== undefined ? { smoke } : {}),
    ...(applied !== undefined ? { applied } : {}),
    next: applied?.wrote === true
      ? "omega chat"
      : applied?.reason === "setup_apply_not_confirmed"
        ? "rerun with --yes or confirm the write interactively"
        : verify?.status === "blocked"
      ? "fix required setup checks, then rerun omega setup --answers <json-or-file> --dry-run --check"
      : "review plan, then run /setup wizard to write or rerun omega setup interactively"
  };
  if (json) {
    writeOut(io, `${JSON.stringify({ setupBootstrap: receipt })}\n`);
    return receipt.ok ? 0 : 1;
  }
  writeOut(io, "omega setup · headless chat setup preview\n");
  writeOut(io, formatSetupPlan(plan, false));
  if (verify !== undefined) {
    writeOut(io, formatSetupVerify(verify, false));
  }
  if (smoke !== undefined) {
    writeOut(io, formatSetupSmoke(smoke, false));
  }
  if (applied !== undefined) {
    writeOut(io, formatHeadlessSetupApply(applied));
  }
  writeOut(io, `  next: ${receipt.next}\n`);
  return receipt.ok ? 0 : 1;
}

function isKnownSetupBackend(backend: string, env: NodeJS.ProcessEnv): boolean {
  if (chatProviderCatalogEntryForBackend(backend) !== undefined) {
    return true;
  }
  const id = backend.trim().toLowerCase();
  return loadCustomProviders(env).some((provider) => provider.id.toLowerCase() === id);
}

function readHeadlessSetupAnswers(
  args: readonly string[],
  workspaceRoot: string
): { readonly ok: true; readonly config: ChatConfig; readonly source?: string } | { readonly ok: false; readonly reason: string } {
  const raw = valueAfter(args, "--answers");
  if (raw === undefined) {
    return { ok: true, config: {} };
  }
  try {
    const trimmed = raw.trim();
    const source = trimmed.startsWith("{") ? undefined : path.resolve(workspaceRoot, trimmed);
    const text = source === undefined ? trimmed : answersFileText(readFileSync(source));
    const parsed = parseJsonText(text);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, reason: "answers JSON must be an object" };
    }
    return {
      ok: true,
      config: normalizeAnswerConfig(parsed as Record<string, unknown>),
      ...(source !== undefined ? { source } : {})
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, reason: maskCaughtErrorText(error, `could not read setup answers: ${message}${inlineAnswersHint(raw)}`) };
  }
}

function normalizeAnswerConfig(raw: Record<string, unknown>): ChatConfig {
  const picked = pickChatConfig(raw);
  const setupShortcuts: {
    projectInstructions?: string;
    commands?: { build?: string; test?: string; lint?: string };
    mcpPolicy?: string;
    subagentPolicy?: string;
    smokePreference?: string;
    sandboxRoots?: readonly string[];
    verification?: readonly string[];
  } = {};
  if (typeof raw.projectInstructions === "string") setupShortcuts.projectInstructions = raw.projectInstructions;
  if (raw.commands !== null && typeof raw.commands === "object" && !Array.isArray(raw.commands)) {
    const commands = raw.commands as Record<string, unknown>;
    const pickedCommands: { build?: string; test?: string; lint?: string } = {};
    if (typeof commands.build === "string") pickedCommands.build = commands.build;
    if (typeof commands.test === "string") pickedCommands.test = commands.test;
    if (typeof commands.lint === "string") pickedCommands.lint = commands.lint;
    if (Object.keys(pickedCommands).length > 0) setupShortcuts.commands = pickedCommands;
  }
  if (typeof raw.mcpPolicy === "string") setupShortcuts.mcpPolicy = raw.mcpPolicy;
  if (typeof raw.subagentPolicy === "string") setupShortcuts.subagentPolicy = raw.subagentPolicy;
  if (typeof raw.smokePreference === "string") setupShortcuts.smokePreference = raw.smokePreference;
  if (Array.isArray(raw.sandboxRoots)) {
    setupShortcuts.sandboxRoots = raw.sandboxRoots.filter((value): value is string => typeof value === "string");
  }
  if (Array.isArray(raw.verification)) {
    setupShortcuts.verification = raw.verification.filter((value): value is string => typeof value === "string");
  }
  if (Object.keys(setupShortcuts).length === 0) {
    return picked;
  }
  return {
    ...picked,
    setup: {
      ...(picked.setup ?? {}),
      ...setupShortcuts
    }
  };
}

function mergeChatConfig(base: ChatConfig, override: ChatConfig): ChatConfig {
  return {
    ...base,
    ...override,
    ...(base.setup !== undefined || override.setup !== undefined ? { setup: { ...(base.setup ?? {}), ...(override.setup ?? {}) } } : {}),
    ...(override.mcpServers !== undefined ? { mcpServers: override.mcpServers } : {})
  };
}

async function storedCredentialBackendsForSetup(io: AuthCommandIo, env: NodeJS.ProcessEnv): Promise<readonly string[]> {
  try {
    const store = io.store ?? savedKeyStore(env);
    const config = await store.load();
    return Object.entries(config.credentials)
      .filter(([vendor, credential]) => credential !== undefined && !isUnusedClaudeToken(vendor, credential.authMode))
      .map(([vendor]) => vendor);
  } catch {
    return [];
  }
}

async function standaloneLiveModelSmokeCheck(input: {
  readonly backend: string;
  readonly model: string;
  readonly env: NodeJS.ProcessEnv;
  readonly io: AuthCommandIo;
}): Promise<() => Promise<ChatSetupSmokeCheck>> {
  if (input.backend === "echo") {
    return liveModelSmokeCheck({
      provider: new EchoModelProvider(),
      backend: input.backend,
      model: input.model
    });
  }
  const vendor = vendorForBackend(input.backend);
  if (vendor === undefined) {
    return async () => ({
      name: "modelProvider",
      level: "required",
      ok: false,
      detail: `${input.backend} backend does not expose a standalone live smoke resolver`,
      next: "use /setup smoke --live inside chat or choose a Connect backend"
    });
  }
  const resolved = permittedBackend(await resolveConnectBackend({
    vendor,
    model: input.model,
    env: input.env,
    ...(input.io.store !== undefined ? { store: input.io.store } : {}),
    ...(input.io.fetch !== undefined ? { fetch: input.io.fetch } : {}), onKeyInsteadOfSignIn: (line) => void process.stderr.write(`${line}\n`)
  }), input.env, input.backend, input.model);
  if (!resolved.ok) {
    return async () => ({
      name: "modelProvider",
      level: "required",
      ok: false,
      detail: `provider resolution failed: ${resolved.reason}`,
      next: "run omega setup or set credential env var"
    });
  }
  return liveModelSmokeCheck({
    provider: resolved.provider,
    backend: input.backend,
    model: resolved.model,
    credentialRef: API_KEY_ENV[vendor]
  });
}

function materializeSetupApplyConfig(config: ChatConfig, projectId: string): ChatConfig {
  return {
    ...config,
    setup: {
      ...(config.setup ?? {}),
      completedAt: new Date().toISOString(),
      projectId: config.setup?.projectId ?? projectId
    }
  };
}

async function confirmHeadlessSetupApply(args: readonly string[], io: AuthCommandIo, file: string): Promise<boolean> {
  if (args.includes("--yes") || args.includes("-y")) {
    return true;
  }
  if (io.prompt === undefined && io.isTty === false) {
    return false;
  }
  const prompt = io.prompt ?? readLine;
  try {
    const answer = await prompt(`Write project chat config to ${file}? [y/N]: `);
    return /^(y|yes)$/i.test(answer.trim());
  } finally {
    if (io.prompt === undefined) {
      closeInteractivePrompt();
    }
  }
}

function formatHeadlessSetupApply(applied: HeadlessSetupApplyReceipt): string {
  return [
    "",
    `  setup apply: ${applied.wrote ? "wrote project config" : "not written"}`,
    `    receipt       ${applied.protocol}`,
    `    file          ${applied.file}`,
    ...(applied.reason !== undefined ? [`    reason        ${applied.reason}`] : []),
    ""
  ].join("\n");
}

function defaultSetupModel(backend: string): string {
  if (backend.trim().toLowerCase() === CLAUDE_CODE_BACKEND) {
    return CLAUDE_CODE_DEFAULT_MODEL;
  }
  const vendor = vendorForBackend(backend);
  return vendor === undefined ? backend : VENDOR_PROFILES[vendor].defaultModel; // DEFAULT_MODELS has no Vertex
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index < 0) {
    return undefined;
  }
  const value = args[index + 1];
  return value && !value.startsWith("--") ? value : undefined;
}

/** Connect Claude subscription via local unmodified Claude Code CLI (`claude`), persist default backend, and print the ready line. */
async function runSetupClaudeCode(
  io: AuthCommandIo,
  store: OmegaConnectStore,
  env: NodeJS.ProcessEnv,
  workspaceRoot: string,
  makeDefault: boolean,
  args: readonly string[] = []
): Promise<number> {
  const loadedManaged = loadManagedSettings(env);
  if (loadedManaged.failClosed === true) {
    (io.stderr ?? io.stdout).write(
      `Login blocked by managed settings: managed settings failed closed (${loadedManaged.errors.join("; ") || "malformed admin file"}).\n`
    );
    return 2;
  }
  const attemptOrg = valueAfter(args, "--org") ?? env["OMEGA_ORG_ID"]?.trim();
  const managedLoginCheck = checkManagedLoginPolicy(loadedManaged.settings, {
    method: "oauth-browser",
    provider: "anthropic",
    ...(attemptOrg !== undefined && attemptOrg.length > 0 ? { orgId: attemptOrg } : {})
  });
  if (!managedLoginCheck.allowed) {
    (io.stderr ?? io.stdout).write(`Login blocked by managed settings: ${managedLoginCheck.reason}\n`);
    return 2;
  } const claudeModelBlocked = setupBackendPolicyBlock(env, setupEffectiveClaudeCodeModel(workspaceRoot, env), CLAUDE_CODE_BACKEND); if (claudeModelBlocked !== undefined) { writeOut(io, claudeModelBlocked); return 1; }
  if (io.prompt === undefined || io.prompt === readLine) {
    closeInteractivePrompt();
  }
  const effectiveIsTty = io.isTty ?? (io.prompt === undefined ? Boolean(process.stdin.isTTY) : false);
  const code = await claudeCodeSubscriptionRoute({
    out: (text) => writeOut(io, text),
    err: (text) => (io.stderr ?? io.stdout).write(text),
    env,
    isTty: effectiveIsTty,
    openBrowser: io.openBrowser ?? defaultOpenBrowser,
    ...(io.locateClaudeCode !== undefined ? { locateClaudeCode: io.locateClaudeCode } : {}),
    ...(io.probeClaudeCodeAuth !== undefined ? { probeClaudeCodeAuth: io.probeClaudeCodeAuth } : {}),
    ...(io.runClaudeCodeLogin !== undefined ? { runClaudeCodeLogin: io.runClaudeCodeLogin } : {})
  });
  if (code !== 0) return code;
  const defaultUpdated = persistDefaultUserChatBackend(chatConfigHome(store.dir, env), CLAUDE_CODE_BACKEND, CLAUDE_CODE_DEFAULT_MODEL, { onlyIfUnset: !makeDefault });
  if (!defaultUpdated && !makeDefault) {
    writeOut(io, `Global default backend unchanged (pass --default to make ${CLAUDE_CODE_BACKEND} the default).\n`);
  }
  const effectiveModel = setupEffectiveClaudeCodeModel(workspaceRoot, env);
  const postClaudePolicy = checkSetupModelPolicy(env, effectiveModel, CLAUDE_CODE_BACKEND);
  if (!postClaudePolicy.allowed) {
    writeOut(io, `Credential stored, but ${maskEchoedSpan(postClaudePolicy.reason)}\n`);
    return 1;
  }
  const cfg = loadChatConfig(workspaceRoot, env);
  const configured = cfg.backend?.trim().toLowerCase() === CLAUDE_CODE_BACKEND;
  const next = configured ? "omega chat" : `omega chat --backend ${CLAUDE_CODE_BACKEND}`;
  const displayedModel = modelPolicyInForce(env) ? effectiveModel : CLAUDE_CODE_DEFAULT_MODEL;
  writeOut(io, withoutNext(io, `Ready. Model: ${displayedModel} (change with /model). Next: ${next}\n`));
  return 0;
}

/** Run OAuth sign-in from inside `omega setup`, persist the default backend, and print the ready line. */
async function runSetupOAuth(
  io: AuthCommandIo,
  store: OmegaConnectStore,
  vendor: ConnectVendor,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  workspaceRoot: string,
  makeDefault: boolean,
  prompt: (q: string, opts?: { readonly masked?: boolean; readonly notice?: string }) => Promise<string>
): Promise<number> {
  const initialOAuthModel = setupTargetModelForVendor(vendor, workspaceRoot, env, "oauth");
  const oauthBlocked = setupBackendPolicyBlock(env, initialOAuthModel, vendor);
  if (oauthBlocked !== undefined) {
    writeOut(io, oauthBlocked);
    return 1;
  }
  const enterpriseUrl = valueAfter(args, "--enterprise-url");
  const clientId = valueAfter(args, "--client-id");
  const defaultModelOverride = managedEnvModelOverrideForSetup(vendor, env);
  const code = await loginViaOAuth(store, vendor, { ...io, prompt }, {
    env,
    acceptSubscriptionTerms: args.includes("--accept-subscription-terms"),
    yesPassed: args.includes("--yes") || args.includes("-y"),
    forceDevice: args.includes("--device") || args.includes("--headless"),
    forceBrowser: args.includes("--browser"), ...(vendor === "vertex" ? { forceAdc: true } : {}), // its only account sign-in: gcloud's
    ...(enterpriseUrl !== undefined ? { enterpriseUrl } : {}),
    ...(clientId !== undefined ? { clientId } : {}),
    ...(defaultModelOverride !== undefined ? { defaultModelOverride } : {})
  });
  if (code !== 0) return code;
  const stored = (await store.load()).credentials[vendor];
  const authMode = stored?.authMode ?? "oauth";
  if (stored !== undefined && !canChatOn(vendor, stored, env)) {
    (io.stderr ?? io.stdout).write(signInWithoutChatNote(vendor, makeDefault));
    return 0;
  }
  const userDefault = userDefaultModelForSetup(vendor, env, authMode);
  const defaultUpdated = userDefault !== undefined && persistDefaultUserChatBackend(chatConfigHome(store.dir, env), vendor, userDefault, { onlyIfUnset: !makeDefault });
  if (!defaultUpdated && !makeDefault) {
    writeOut(io, `Global default backend unchanged (pass --default to make ${vendor} the default).\n`);
  }
  const effectiveModel = setupTargetModelForVendor(vendor, workspaceRoot, env, authMode);
  const postOAuthPolicy = checkSetupModelPolicy(env, effectiveModel, vendor);
  if (!postOAuthPolicy.allowed) {
    writeOut(io, `Credential stored, but ${maskEchoedSpan(postOAuthPolicy.reason)}\n`);
    return 1;
  }
  writeOut(io, withoutNext(io, setupReadyLine(vendor, workspaceRoot, env, authMode)));
  return 0;
}

/** The ready line without the command to run next, where the question after the command starts the chat itself (after-sign-in.ts). */
const withoutNext = (io: AuthCommandIo, line: string): string =>
  io.onConnected === undefined ? line : line.replace(/ Next: omega[^\n]*\n$/u, "\n");

/** What a chat runs on after this way of connecting. */
function backendOfWay(way: Exclude<SetupWay, { readonly kind: "leave" | "stopped" | "key" }>): string | undefined {
  if (way.kind === "service") return way.service.id;
  if (way.kind === "gateway") return undefined;
  const name = way.kind === "found" ? way.login : way.vendor;
  return name === "codex" ? "openai" : name;
}

// Re-export so index.ts can dispatch `auth` through the same module group if desired.
export { authCommand };

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskCaughtErrorText, maskEchoedField, maskEchoedSpan } from "./environment-variable-name.js";
import { permittedBackend } from "./model-policy.js";
import { SETUP_ANSWER_LIMIT, SETUP_FIRST_QUESTION_NOTE, SETUP_OUTPUT_REDIRECTED_NOTE, answersFileText, inlineAnswersHint, isClaudeCodeAnswer, noSetupKeyEntered, setupKeyNote, setupAnswerVendor, setupKeyRefused, unknownSetupAnswer } from "./connect/setup-answers.js";

import { verifyVendorApiKey } from "./providers/live-key-check.js";
import { canonicalizeModelAlias } from "./connect/model-aliases.js";
import { modelPolicyInForce } from "./model-policy.js";

interface SetupManagedPolicyBlockedBackend {
  readonly backend: string;
  readonly model: string;
  readonly reason: string;
}

interface SetupManagedPolicyBlock {
  readonly reason: string;
  readonly blockedBackends?: readonly SetupManagedPolicyBlockedBackend[];
}

interface SetupManagedPolicyReceipt {
  readonly status: "blocked";
  readonly reason: string;
  readonly blockedBackends?: readonly SetupManagedPolicyBlockedBackend[];
}

function buildSetupManagedPolicyReceipt(block: SetupManagedPolicyBlock): SetupManagedPolicyReceipt {
  return {
    status: "blocked",
    reason: block.reason,
    ...(block.blockedBackends !== undefined ? { blockedBackends: block.blockedBackends } : {})
  };
}

function setupManagedFailClosedReason(env: NodeJS.ProcessEnv): string | undefined {
  const managed = loadManagedSettings(env);
  if (managed.failClosed !== true) return undefined;
  const detail = managed.errors.join("; ") || "unreadable or malformed managed settings file";
  return `Managed settings failed closed (${detail}).`;
}

function canonicalizeSetupModel(backend: string, model: string): string {
  const trimmed = model.trim();
  if (trimmed.length === 0) return trimmed;
  const vendor = vendorForBackend(backend);
  if (vendor !== undefined) {
    const prefix = /^([^*/:]+)[/:](.+)$/u.exec(trimmed);
    const bare = prefix !== null && vendorForBackend(prefix[1]) === vendor ? prefix[2]!.trim() : trimmed;
    return canonicalizeModelAlias(vendor, bare);
  }
  if (backend.trim().toLowerCase() === CLAUDE_CODE_BACKEND) {
    const prefix = /^([^*/:]+)[/:](.+)$/u.exec(trimmed);
    const bare = prefix !== null && (vendorForBackend(prefix[1]) === "anthropic" || prefix[1]!.trim().toLowerCase() === CLAUDE_CODE_BACKEND)
      ? prefix[2]!.trim()
      : trimmed;
    return canonicalizeModelAlias("anthropic", bare);
  }
  return trimmed;
}

function resolveSetupBackendAndModel(
  backend: string,
  rawModel: string | undefined
): { readonly backend: string; readonly model: string } {
  const vendor = vendorForBackend(backend);
  const resolvedBackend = vendor ?? backend.trim().toLowerCase();
  const baseModel =
    (rawModel !== undefined && rawModel.trim().length > 0 ? rawModel.trim() : undefined)
    || defaultSetupModel(resolvedBackend);
  return {
    backend: resolvedBackend,
    model: canonicalizeSetupModel(resolvedBackend, baseModel)
  };
}

function setupEffectiveClaudeCodeModel(workspaceRoot: string, env: NodeJS.ProcessEnv): string {
  const cfg = loadChatConfig(workspaceRoot, env);
  const configured = cfg.backend?.trim().toLowerCase() === CLAUDE_CODE_BACKEND;
  return (configured ? cfg.model?.trim() : undefined) || CLAUDE_CODE_DEFAULT_MODEL;
}

function managedEnvModelOverrideForSetup(vendor: ConnectVendor, env: NodeJS.ProcessEnv): string | undefined {
  if (!modelPolicyInForce(env)) return undefined;
  const envModel = env[VENDOR_PROFILES[vendor].modelEnv]?.trim();
  if (envModel === undefined || envModel.length === 0) return undefined;
  const canonical = canonicalizeModelAlias(vendor, envModel);
  return checkSetupModelPolicy(env, canonical, vendor).allowed ? canonical : undefined;
}

function userDefaultModelForSetup(
  vendor: ConnectVendor,
  env: NodeJS.ProcessEnv,
  authMode: Parameters<typeof defaultModelForVendor>[1]
): string | undefined {
  const vendorDefault = defaultModelForVendor(vendor, authMode);
  if (!modelPolicyInForce(env)) return vendorDefault;
  const envOverride = managedEnvModelOverrideForSetup(vendor, env);
  if (envOverride !== undefined) return envOverride;
  return checkSetupModelPolicy(env, vendorDefault, vendor).allowed ? vendorDefault : undefined;
}

function setupTargetModelForVendor(
  vendor: ConnectVendor,
  workspaceRoot: string,
  env: NodeJS.ProcessEnv,
  authMode: Parameters<typeof defaultModelForVendor>[1]
): string {
  const cfg = loadChatConfig(workspaceRoot, env);
  const configured = cfg.backend !== undefined && vendorForBackend(cfg.backend) === vendor;
  const raw = (configured ? cfg.model?.trim() : undefined)
    || env[VENDOR_PROFILES[vendor].modelEnv]?.trim()
    || defaultModelForVendor(vendor, authMode);
  return canonicalizeModelAlias(vendor, raw);
}

function checkSetupModelPolicy(
  env: NodeJS.ProcessEnv,
  model: string,
  backend: string
): { readonly allowed: true } | { readonly allowed: false; readonly reason: string } {
  const resolved = resolveSetupBackendAndModel(backend, model);
  const providers = resolved.backend === CLAUDE_CODE_BACKEND ? [CLAUDE_CODE_BACKEND, "anthropic"] : [resolved.backend];
  for (const provider of providers) {
    const check = checkCurrentModelPolicy(env, resolved.model, provider);
    if (!check.allowed) return check;
  }
  return { allowed: true };
}

function setupBackendPolicyBlock(env: NodeJS.ProcessEnv, model: string, backend: string): string | undefined {
  const check = checkSetupModelPolicy(env, model, backend);
  return check.allowed ? undefined : `${maskEchoedSpan(check.reason)} Nothing saved.\n`;
}

function filterSetupReadyByPolicy(
  detected: readonly ReadySetupBackend[],
  config: Awaited<ReturnType<OmegaConnectStore["load"]>>,
  workspaceRoot: string,
  env: NodeJS.ProcessEnv
): {
  readonly allowed: ReadySetupBackend[];
  readonly blocked: SetupManagedPolicyBlockedBackend[];
} {
  const allowed: ReadySetupBackend[] = [];
  const blocked: SetupManagedPolicyBlockedBackend[] = [];
  for (const entry of detected) {
    const authMode = entry.source === "stored" ? config.credentials[entry.backend]?.authMode : "apiKey";
    const model = setupTargetModelForVendor(entry.backend, workspaceRoot, env, authMode);
    const check = checkSetupModelPolicy(env, model, entry.backend);
    if (check.allowed) {
      allowed.push(entry);
    } else {
      blocked.push({ backend: entry.backend, model, reason: check.reason });
    }
  }
  return { allowed, blocked };
}

function evaluateSetupClaudeCodeReadiness(input: {
  readonly namedVendor: ConnectVendor | undefined;
  readonly savedChatCfg: ChatConfig;
  readonly env: NodeJS.ProcessEnv;
  readonly io: AuthCommandIo;
}): {
  readonly ready: boolean;
  readonly model: string;
  readonly blocked?: SetupManagedPolicyBlockedBackend;
} {
  const model = input.savedChatCfg.model?.trim() || CLAUDE_CODE_DEFAULT_MODEL;
  const detected =
    input.namedVendor === undefined &&
    input.savedChatCfg.backend?.trim().toLowerCase() === CLAUDE_CODE_BACKEND &&
    (input.io.locateClaudeCode !== undefined ? input.io.locateClaudeCode().ok : claudeCodeBinaryPresent(input.env));
  if (!detected) return { ready: false, model };
  const policy = checkSetupModelPolicy(input.env, model, CLAUDE_CODE_BACKEND);
  return policy.allowed
    ? { ready: true, model }
    : { ready: false, model, blocked: { backend: CLAUDE_CODE_BACKEND, model, reason: policy.reason } };
}

function writeSetupManagedPolicyBlock(
  io: AuthCommandIo,
  block: SetupManagedPolicyBlock,
  context: { readonly json: boolean; readonly workspaceRoot: string; readonly projectId: string; readonly env: NodeJS.ProcessEnv }
): number {
  if (context.json) {
    const receipt = buildSetupChatOnboardingReceipt({
      ready: [],
      workspaceRoot: context.workspaceRoot,
      projectId: context.projectId,
      env: context.env,
      managedPolicyBlock: block
    });
    writeOut(io, `${JSON.stringify({ setupOnboarding: receipt })}\n`);
  } else {
    writeOut(io, `✗ Not ready to chat: ${maskEchoedSpan(block.reason)} Nothing saved.\n`);
  }
  return 1;
}

function writeHeadlessFailClosed(
  io: AuthCommandIo,
  env: NodeJS.ProcessEnv,
  context: { readonly json: boolean; readonly workspaceRoot: string; readonly projectId: string }
): number | undefined {
  const reason = setupManagedFailClosedReason(env);
  if (reason === undefined) return undefined;
  if (context.json) {
    writeOut(io, `${JSON.stringify({ setupBootstrap: {
      ok: false,
      writes: false,
      workspace: context.workspaceRoot,
      project: context.projectId,
      reason: "managed_settings_failed_closed",
      detail: reason,
      next: "fix or remove the system managed settings file"
    } })}\n`);
  } else {
    writeOut(io, `✗ Not ready to chat: ${maskEchoedSpan(reason)} Nothing written.\n`);
  }
  return 1;
}

function writeHeadlessModelPolicyBlock(
  io: AuthCommandIo,
  env: NodeJS.ProcessEnv,
  context: { readonly json: boolean; readonly backend: string; readonly model: string }
): number | undefined {
  const policy = checkSetupModelPolicy(env, context.model, context.backend);
  if (policy.allowed) return undefined;
  writeOut(io, context.json
    ? `${JSON.stringify({ setupBootstrap: { ok: false, writes: false, reason: "managed_policy_blocked", backend: context.backend, model: context.model, detail: policy.reason, next: "choose a model allowed by managed policy" } })}\n`
    : `omega setup: ${maskEchoedSpan(policy.reason)} Nothing written.\n`);
  return 1;
}
import { defaultModelNotice } from "./chat/default-model-notice.js";
import { startModel } from "./chat/start-default-model.js";
import { incompleteApiKeyReason, pastedApiKey } from "./auth/pasted-api-key.js";
import { noteSavedProfileHome, savedKeyStore } from "./chat/key-stores.js"; // appended so no line above moves
import { chatConfigHome } from "./chat/config.js";
import { plainNamesNotice, withPlainNames } from "./chat-command/plain-names.js";
import { parseJsonText } from "./json-file.js";
import { wordToCopy } from "./copy-line.js";
import { isTosAcknowledgedForVendor } from "./connect/store.js";
import type { SetupWay } from "./setup-connect.js";

/** Opens the list of the ways to connect, for a person at a terminal. Its code is loaded here, so no other command loads it. */
async function setupWays(host: {
  readonly env: NodeJS.ProcessEnv;
  readonly store: OmegaConnectStore;
  readonly workspaceRoot: string;
  readonly args: readonly string[];
  readonly detected: readonly ReusableLoginEntry[];
  readonly fetch?: typeof fetch;
}): Promise<{ readonly stdout: NodeJS.WriteStream; readonly ask: (keyOf: ConnectVendor | undefined) => Promise<SetupWay> }> {
  const { env, store, workspaceRoot, args, detected } = host;
  const fetches = host.fetch !== undefined ? { fetch: host.fetch } : {};
  const [{ SetupScreens }, { chooseSetupWay, withoutPlaces }, { foundLoginRefusal }, probes] = await Promise.all([
    import("./setup-list.js"),
    import("./setup-connect.js"),
    import("./chat/tui/found-login-rows.js"),
    Promise.all(LOCAL_SERVER_VENDORS.filter(isLocalServerVendor).map(async (vendor) => await probeLocalServer(vendor, { env, ...fetches }))),
  ]);
  let isAgain = false;
  return {
    stdout: withoutPlaces(process.stdout),
    ask: async (keyOf) => {
      if (isAgain) process.stdout.write("\n"); // below what went wrong
      isAgain = true;
      const config = await store.load();
      closeInteractivePrompt(); // two readers would share the keys
      const screens = new SetupScreens();
      try {
        return await chooseSetupWay({
          screens,
          env,
          workspaceRoot,
          // A `claude` program alone may have nobody signed in. On a Mac its sign-in stands in no file, so there the program counts.
          found: detected
            .filter(({ vendor, source }) => (source === "file" || process.platform === "darwin") && foundLoginRefusal(vendor, env) === undefined)
            .map(({ vendor }) => vendor),
          local: probes.filter(({ models }) => models.length > 0).map(({ vendor }) => vendor),
          knowsTerms: (vendor) => args.includes("--accept-subscription-terms") || isTosAcknowledgedForVendor(config, vendor),
          ...fetches,
          ...(keyOf !== undefined ? { begin: { keyOf } } : args.includes("--oauth") ? { begin: "plans" as const } : {}),
        });
      } finally {
        screens.end();
      }
    },
  };
}

interface PickedWayContext {
  readonly io: AuthCommandIo;
  readonly store: OmegaConnectStore;
  readonly env: NodeJS.ProcessEnv;
  readonly workspaceRoot: string;
  readonly makeDefault: boolean;
  readonly args: readonly string[];
  readonly prompt: (q: string, opts?: { readonly masked?: boolean; readonly notice?: string }) => Promise<string>;
}

/** Does what was picked, with the code that a typed answer runs too. */
async function connectPickedWay(way: Exclude<SetupWay, { readonly kind: "leave" | "stopped" | "key" }>, context: PickedWayContext): Promise<number> {
  const { io, store, env, workspaceRoot, makeDefault, prompt } = context;
  if (way.kind === "local") return await saveLocalServerChoice(io, way.vendor, env, workspaceRoot, makeDefault);
  if (way.kind === "service") return await connectOwnService(way.service, context);
  if (way.kind === "gateway") {
    const { gatewayLoginCommand } = await import("./gateway-cli-commands.js");
    const code = await gatewayLoginCommand(way.key !== undefined ? ["--api-key", way.key] : ["--device"], { stdout: io.stdout, stderr: io.stderr ?? process.stderr, env, isTty: true });
    if (code === 0) writeOut(io, withoutNext(io, "Ready. Next: omega chat\n"));
    return code;
  }
  const args = way.acceptsTerms ? [...context.args, "--accept-subscription-terms"] : context.args;
  const name = way.kind === "plan" ? way.vendor : way.login;
  if (name === "claude-code") return await runSetupClaudeCode(io, store, env, workspaceRoot, makeDefault, args);
  const vendor: ConnectVendor = name === "codex" ? "openai" : name;
  // Azure signs in with its own program, and a login that was found is only read.
  if (way.kind === "plan" && vendor !== "azure") return await runSetupOAuth(io, store, vendor, args, env, workspaceRoot, makeDefault, prompt);
  const flags = [...(way.acceptsTerms ? ["--accept-subscription-terms"] : []), ...(makeDefault ? ["--default"] : [])];
  const code = await authCommand(["login", `--${vendor}`, "--reuse", ...flags], { ...io, env, store, prompt });
  const stored = code === 0 ? (await store.load()).credentials[vendor] : undefined;
  if (stored !== undefined && canChatOn(vendor, stored, env)) writeOut(io, withoutNext(io, setupReadyLine(vendor, workspaceRoot, env, stored.authMode)));
  return code;
}

/** Saves a service with its own address, which has answered already, and the model that was picked from its list. */
async function connectOwnService(
  service: Extract<SetupWay, { readonly kind: "service" }>["service"],
  { io, store, env, workspaceRoot }: PickedWayContext
): Promise<number> {
  const { id, address, key, model, isKnown, hasList, kind } = service;
  const blocked = setupBackendPolicyBlock(env, model, id);
  if (blocked !== undefined) {
    writeOut(io, blocked);
    return 1;
  }
  const { providersRegistryCommand } = await import("./models-registry-command.js");
  let wrong = "";
  const code = await providersRegistryCommand(
    ["add", kind === "anthropic" ? "--anthropic-compatible" : "--openai-compatible", address, "--id", id, key === "" ? "--keyless" : "--key-stdin", "--default-model", model, "--json",
      ...(hasList ? ["--discover"] : []), ...(isKnown ? ["--replace"] : [])],
    {
      stdout: { write: () => true },
      stderr: { write: (text: string) => { wrong += text; return true; } },
      env,
      cwd: workspaceRoot,
      readStdin: async () => key,
      ...(io.fetch !== undefined ? { fetch: io.fetch } : {})
    }
  );
  if (code !== 0) {
    (io.stderr ?? io.stdout).write(`${maskEchoedSpan(wrong.trim())}\n`);
    return code;
  }
  // This very model was picked from a list a moment ago: every next chat begins with it, whatever was there before.
  persistDefaultUserChatBackend(chatConfigHome(store.dir, env), id, model, { isChosen: true });
  const saved = loadChatConfig(workspaceRoot, env);
  const isNext = saved.backend === id && (saved.model === undefined || saved.model === model);
  writeOut(io, `✓ Connected ${maskEchoedSpan(new URL(address).host)}.\n`);
  writeOut(io, withoutNext(io, `Ready. Model: ${maskEchoedSpan(model)} (change with /model). Next: ${isNext ? "omega chat" : `omega chat --backend ${wordToCopy(id, "NAME")} --model ${wordToCopy(model, "MODEL")}`}\n`));
  return 0;
}
import { isServiceAddress } from "./connect/service-address.js";
