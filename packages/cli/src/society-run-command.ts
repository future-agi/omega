/**
 * `omega society run`: one society on one goal, through the runners `omega chat` uses for its society turns, and
 * the model resolution `omega society form --model` shares.
 *
 * - `--route fixed` (the default) is `runSocietyChatTurn`: a roster from the goal, the members, one synthesized
 *   answer, inside the chat's one-minute bound for the whole run.
 * - `--route elastic` is `runElasticSocietyChatTurn`: members scale to the independent parts of the goal (fork,
 *   solve, join), inside the chat's two-minute bound.
 * - `--route tree` is the society tree (`runSociety`, which runs `runSocietyTree`) with the chat's execution verifier:
 *   a node's answer that holds a runnable code block is run, and its exit code is the node's verdict. The block runs
 *   in a scratch directory under the chat's sandbox policy, and the directory is removed after the run. The whole
 *   tree gets 180 s, where the society runtime's own default is 60 s.
 *
 * `--max-seconds <n>` sets the whole run's time limit on every route ({@link SOCIETY_RUN_DEFAULT_SECONDS} otherwise).
 * `--token-budget <n>` and `--cost-budget-usd <usd>` set the whole run's budget on every route (society/run-budget.ts):
 * every model call of the run counts, and a spent budget stops the run. `<n>` is a whole number of at least 1 and
 * `<usd>` a plain decimal amount above 0; any other value, `--cost-budget-usd` on a model with no price, and
 * `--token-budget` on a model that reports no token usage (echo) are refused before any call.
 *
 * What it prints: the members with their roles, the result, the token usage the runner counted, and why the run
 * stopped (`terminatedBy`, absent when it delivered; {@link societyRunTimeLimitStop} at the time limit, and
 * {@link societyRunBudgetStopText} at a budget). Exit codes: 0 when the run delivered its result, 1 when it ran and
 * stopped without one (a partial result is still printed; an answer that only leaves parts out, or was made without a plan, is 0), 2 for a usage error or no model, and
 * {@link SOCIETY_RUN_BUDGET_EXIT} (3) when its budget stopped it.
 */
import { spawnSync } from "./own-programs.js";
import { mkdtemp, rm } from "node:fs/promises";
import { availableParallelism, tmpdir } from "node:os";
import path from "node:path";
import { DockerSandbox, LocalSandbox, OMEGA_FAN_OUT_MAX_CONCURRENCY, resolveSocietyFanOutConcurrency, type ModelProvider, type Sandbox } from "@omega/core";
import { parseMaxOutputTokens, withMaxOutputTokens } from "./cli-model-providers.js";
import type { SocietyEvent, SocietyTree } from "./society/contract.js";
import type { ExecutionVerdict, RunnableLang } from "./society/execution-verifier.js";
import { societyWorkingNotesFinalAnswer } from "./society/final-answer.js";
import {
  createSocietyRunBudget,
  societyRunBudgetFromFlags,
  societyRunBudgetStopText,
  societyRunModelReportsNoUsage,
  societyRunEndpoint,
  societyRunModelUnpricedReason,
  type SocietyRunBudget,
  type SocietyRunBudgetInFlight
} from "./society/run-budget.js";

/** The flags `omega society run` reads; any other `--flag` is refused (society-command.ts). */
export const SOCIETY_RUN_FLAGS = Object.freeze({
  valueFlags: Object.freeze(["--goal", "--route", "--model", "--max-agents", "--max-depth", "--max-seconds", "--token-budget", "--cost-budget-usd", "--max-output-tokens", "--max-concurrent-subtasks", "--sandbox", "--docker-image", "--goal-file", "--member-timeout", "--copies-dir", "--copies-max-files", "--copies-max-mb"]),
  booleanFlags: Object.freeze(["--json", "--help", "--member-copies"])
});

export const SOCIETY_RUN_SANDBOX_MODES = Object.freeze(["auto", "local", "docker"] as const);
export type SocietyRunSandboxMode = (typeof SOCIETY_RUN_SANDBOX_MODES)[number];

export const SOCIETY_RUN_ROUTES = Object.freeze(["fixed", "elastic", "tree"] as const);
export type SocietyRunRoute = (typeof SOCIETY_RUN_ROUTES)[number];

/**
 * `--max-agents` takes any whole number of at least 1, or `unlimited` (also `0`) for no member limit, on every route.
 * `fixed` and `tree` run the society tree, whose teams seat 5 members by default (run-society.ts SOCIETY_TREE_SEATS)
 * and up to `--max-agents` when it is larger. `elastic` runs one member per part of the goal, at most `--max-agents` of them,
 * and at most `--max-concurrent-subtasks` at the same time ({@link societyRunConcurrency}); the rest wait their turn.
 * What protects the machine and the bill is that width and the run's budgets, not the member count.
 */
export const SOCIETY_RUN_UNLIMITED = Number.POSITIVE_INFINITY;
/** The member rows the text report prints; `--json` lists every member. */
export const SOCIETY_RUN_MEMBER_ROWS = 50;

/**
 * Each route's whole-run time limit in seconds when `--max-seconds` is absent. `fixed` and `elastic` keep the bounds
 * of omega chat's society turns (60 s and 120 s); `tree` gets 180 s, where the society runtime's own default (60 s,
 * `DEFAULT_SOCIETY_MAX_WALL_CLOCK_MS` in core) stopped a real-model tree before its critic had answered.
 */
export const SOCIETY_RUN_DEFAULT_SECONDS: Readonly<Record<SocietyRunRoute, number>> = Object.freeze({
  fixed: 60,
  elastic: 120,
  tree: 180
});

/** The largest `--max-seconds`: one hour. */
export const SOCIETY_RUN_MAX_SECONDS = 3_600;

/** What `terminatedBy` says when a run stops at its whole-run time limit of `seconds`: the limit and the flag that sets it. */
export function societyRunTimeLimitStop(seconds: number): string {
  return `stopped at the ${seconds} s time limit (--max-seconds)`;
}

/** The exit code of a run that its `--token-budget` or `--cost-budget-usd` stopped. */
export const SOCIETY_RUN_BUDGET_EXIT = 3;

/** The model a `--model` value names (`model`: its name, when the resolver knows it), or why there is none. */
export type SocietyModelResolution =
  | { readonly ok: true; readonly provider: ModelProvider; readonly model?: string }
  | { readonly ok: false; readonly message: string };

/** Resolves `--model` (undefined when the flag is absent). Injected by tests; {@link resolveSocietyModel} otherwise. */
export type SocietyModelResolver = (spec: string | undefined, env: NodeJS.ProcessEnv) => Promise<SocietyModelResolution>;

const NO_MODEL =
  "no model to run on. Pass --model <vendor:model>, such as openrouter:google/gemini-3.5-flash, with that vendor's key " +
  "stored by omega login or in its key variable (--model echo runs the plumbing with no model).";

/**
 * `--model vendor:model` resolved as `omega run --backend <vendor> --model <model>` resolves it (a key from
 * `omega login` or the vendor's key variable; a custom provider by its id); `echo` (no colon) is the echo model. With
 * no `--model`, the model `omega chat` uses when given no flags: the backend and model saved by omega setup in
 * `<workspace>/.omega/chat.config.json`, or in `~/.omega/config.json`, otherwise what the environment gives; refused when that
 * is its offline echo fallback.
 */
export async function resolveSocietyModel(
  spec: string | undefined,
  env: NodeJS.ProcessEnv,
  workspace: string = process.cwd()
): Promise<SocietyModelResolution> {
  const [{ resolveChatBackend }, { augmentArgsWithConfig, loadChatConfig }, { personChatChoice }] = await Promise.all([
    import("./chat/backend-resolution.js"),
    import("./chat/config.js"),
    import("./chat/unnamed-model.js")
  ]);
  // Read only: unlike the chat's startup load, this never migrates the project config file.
  const config = withoutSavedRetryOff(loadChatConfig(workspace, env)); // its maxRetries applies with and without --model
  if (spec === undefined) {
    // As omega chat with no flags (chat/startup-runtime.ts): the saved config becomes its --backend/--model.
    const saved = augmentArgsWithConfig([], config);
    const choice = await personChatChoice(saved, env);
    const chat = await resolveChatBackend({ env }, choice === undefined ? saved : [...saved, "--backend", choice.vendor], { config });
    if (!chat.ok) return { ok: false, message: chat.message };
    if (chat.keylessFallback === true) return { ok: false, message: NO_MODEL }; const refusal = resolvedModelRefusal(env, chat, config) ?? signInRuleRefusal(env, chat, choice?.vendor ?? config.backend); if (refusal !== undefined) return { ok: false, message: refusal };
    const { wrapCliModelRetry } = await import("./backend-provider.js"), { localOnlyResolvedRefusal } = await import("./local-only-backend.js"), leavesHere = localOnlyResolvedRefusal(chat.provider, choice?.vendor ?? config.backend, env); if (leavesHere !== undefined) return { ok: false, message: leavesHere }; (await import("./chat/saved-payer.js")).saySignInElsewhere(chat.provider, env);
    return { ok: true, provider: wrapCliModelRetry(chat.provider, env, config.maxRetries, sayProviderPause()), ...(chat.model !== undefined ? { model: chat.model } : {}) };
  }
  const colon = spec.indexOf(":");
  const vendor = (colon < 0 ? spec : spec.slice(0, colon)).trim();
  const model = colon < 0 ? undefined : spec.slice(colon + 1).trim();
  if (vendor === "" || model === "") {
    return { ok: false, message: `--model needs vendor:model, such as openrouter:google/gemini-3.5-flash (got ${JSON.stringify(spec)}).` };
  }
  const { resolveBackendProvider } = await import("./backend-provider.js");
  const resolved = await resolveBackendProvider(["--backend", vendor, ...(model !== undefined ? ["--model", model] : []), ...(config.maxRetries !== undefined ? ["--max-retries", String(config.maxRetries)] : [])], env);
  return resolved.ok
    ? { ok: true, provider: resolved.provider, ...(resolved.model !== undefined ? { model: resolved.model } : {}) }
    : { ok: false, message: resolved.message };
}

/** The model name a cost budget prices: the resolver's, else the model part of `--model`, else the provider's. */
function societyRunModelId(spec: string | undefined, resolution: { readonly provider: ModelProvider; readonly model?: string }): string {
  const colon = spec?.indexOf(":") ?? -1;
  return resolution.model ?? (colon >= 0 ? spec!.slice(colon + 1).trim() : undefined) ?? resolution.provider.route?.modelId ?? resolution.provider.id;
}

export interface SocietyRunIo {
  readonly stdout: Pick<NodeJS.WriteStream, "write">;
  readonly stderr: Pick<NodeJS.WriteStream, "write">;
  readonly env: NodeJS.ProcessEnv;
  readonly resolveModel: SocietyModelResolver;
}

/** One member of the run: its id, its role (the label the society tree shows), its node and how it ended. */
export interface SocietyRunMember {
  readonly id: string;
  readonly role: string;
  readonly nodeId: string;
  readonly status: string;
  /** Short failure reason when status is "failed". */
  readonly reason?: string;
}

/** Execution-verification summary for `--route tree` when a runnable code block is present. */
export interface SocietyRunVerificationReport {
  readonly status: "passed" | "failed" | "unverified";
  readonly verified: boolean;
  readonly executed: boolean;
  readonly language?: RunnableLang;
  readonly reason: string;
  readonly hint?: string;
}

/** What `--json` prints. `terminatedBy` is null when the run delivered its result. */
export interface SocietyRunReport {
  readonly route: SocietyRunRoute;
  readonly goal: string;
  readonly model: string;
  readonly members: readonly SocietyRunMember[];
  readonly roles: readonly string[];
  readonly result: string;
  readonly deliverable: boolean;
  readonly verified?: boolean;
  readonly unverified?: boolean;
  readonly verification?: SocietyRunVerificationReport;
  readonly usage: { readonly inputTokens: number; readonly outputTokens: number };
  readonly terminatedBy: string | null;
  /** At a spent budget: the calls already sent and still running, stopped uncounted (run-budget.ts inFlightAtStop). */
  readonly inFlightAtStop?: SocietyRunBudgetInFlight;
}

interface RouteOutcome {
  readonly text: string;
  readonly tree: SocietyTree;
  readonly usage: { readonly inputTokens: number; readonly outputTokens: number };
  readonly deliverable: boolean;
  readonly verification?: SocietyRunVerificationReport;
  /** Why it stopped, in the runner's own words, when it did not deliver. */
  readonly stopReason?: string;
  /** True when the runner says its whole-run wall clock ended the run. */
  readonly timeLimit?: boolean;
}

/** A runner's reason that names its wall clock: core's `maxWallClockMs:<ms>`, or the chat bound's "wall-clock deadline" (not a quoted part of the goal). */
const WALL_CLOCK_REASON = /^[^"]*(?:\bmaxWallClockMs:\d+|\bwall-clock deadline\b)/u;

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

/** A refusal of the run: its reason on stderr, and with --json one JSON object on `jsonOut` too, so a script never gets an empty stdout. */
function usageErrors(jsonOut: Pick<NodeJS.WriteStream, "write"> | undefined): (err: Pick<NodeJS.WriteStream, "write">, message: string) => number {
  return (err, message) => {
    const error = maskEchoedSpan(message);
    err.write(`society run: ${error}\n`);
    jsonOut?.write(`${JSON.stringify({ deliverable: false, error }, null, 2)}\n`);
    return 2;
  };
}

/** The reason a chat runner wrote into a result it could not finish ("_Partial result: <why>._", "I stopped ...: <why>"). */
function reasonInText(text: string): string | undefined {
  const partial = [...text.matchAll(/_Partial result: ([^\n]+)\._/g)].at(-1)?.[1];
  if (partial !== undefined) return partial;
  return /I stopped before (?:producing an answer|completing the answer): ([^\n(]+?)(?: \(|\.(?:\s|$))/u.exec(text)?.[1]?.trim();
}

function membersOf(tree: SocietyTree): SocietyRunMember[] {
  const members: SocietyRunMember[] = [];
  for (const node of tree.nodes.values()) {
    for (const agent of node.agents) {
      // One reason source: the status line, --json and the stderr "failed:" line all use societyRunFailureReason.
      const reason = agent.status === "failed" ? societyRunFailureReason(agent.activity) : undefined;
      addSocietyRunMember(members, { id: agent.id, role: agent.label, nodeId: node.id, status: agent.status, ...(reason !== undefined ? { reason } : {}), ...(agent.attempts !== undefined ? { attempts: agent.attempts } : {}) });
    }
  }
  return members;
}

/**
 * `omega society run`, on arguments society-command.ts has already checked against {@link SOCIETY_RUN_FLAGS}.
 */
export async function runSocietyRunSubcommand(args: readonly string[], io: SocietyRunIo): Promise<number> {
  const { stdout: out } = io; let { stderr: err } = io; const json = args.includes("--json"), usage = usageErrors(json ? out : undefined);
  const goalRead = await societyRunGoal(args); if (!goalRead.ok) return usage(err, goalRead.message); const goal = goalRead.goal; // --goal <text>, or --goal-file <path> for a goal too long for one argument
  if (goal === undefined || goal.trim() === "") return usage(err, "--goal <text> (or --goal-file <path>) is required");
  const route = (valueAfter(args, "--route") ?? "fixed") as SocietyRunRoute;
  if (!SOCIETY_RUN_ROUTES.includes(route)) return usage(err, `--route must be fixed, elastic or tree, not ${JSON.stringify(route)}.`);
  const agentsArg = valueAfter(args, "--max-agents");
  const maxAgents = parseSocietyRunCount(agentsArg, true);
  if (Number.isNaN(maxAgents)) {
    return usage(err, `--max-agents needs a whole number of at least 1, or unlimited (also 0) for no member limit, not ${JSON.stringify(agentsArg)}.`);
  }
  const depthArg = valueAfter(args, "--max-depth"); const maxDepth = parseSocietyRunDepth(depthArg);
  if (Number.isNaN(maxDepth)) return usage(err, `--max-depth needs a whole number of at least 0, or unlimited, not ${JSON.stringify(depthArg)}.`);
  if (maxDepth !== undefined && route === "elastic") return usage(err, "--max-depth needs --route fixed or --route tree; the elastic route runs one level of members.");
  const secondsArg = valueAfter(args, "--max-seconds");
  const maxSeconds = secondsArg === undefined ? undefined : /^[1-9][0-9]*$/u.test(secondsArg) ? Number(secondsArg) : Number.NaN;
  if (maxSeconds !== undefined && !(maxSeconds >= 1 && maxSeconds <= SOCIETY_RUN_MAX_SECONDS)) {
    return usage(err, `--max-seconds needs a whole number of seconds from 1 to ${SOCIETY_RUN_MAX_SECONDS}, not ${JSON.stringify(secondsArg)}.`);
  }
  const limitSeconds = maxSeconds ?? (args.includes("--member-copies") && canAnswerCards(io) ? SOCIETY_RUN_MEMBER_COPIES_DEFAULT_SECONDS : SOCIETY_RUN_DEFAULT_SECONDS[route]); const memberTimeout = parseSocietyRunCount(valueAfter(args, "--member-timeout"), false); if (Number.isNaN(memberTimeout)) return usage(err, `--member-timeout needs a whole number of seconds of at least 1, not ${JSON.stringify(valueAfter(args, "--member-timeout"))}.`);
  const tokenArg = valueAfter(args, "--token-budget");
  const tokenBudget = tokenArg === undefined ? undefined
    : /^[1-9][0-9]*$/u.test(tokenArg) && Number(tokenArg) <= Number.MAX_SAFE_INTEGER ? Number(tokenArg) : Number.NaN;
  if (Number.isNaN(tokenBudget)) return usage(err, `--token-budget needs a whole number of tokens of at least 1, not ${JSON.stringify(tokenArg)}.`);
  const costArg = valueAfter(args, "--cost-budget-usd");
  const costBudgetUsd = costArg === undefined ? undefined
    : /^(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)$/u.test(costArg) && Number(costArg) > 0 ? Number(costArg) : Number.NaN;
  if (Number.isNaN(costBudgetUsd)) return usage(err, `--cost-budget-usd needs an amount in US dollars above 0, such as 0.50, not ${JSON.stringify(costArg)}.`);
  const cap = parseMaxOutputTokens(valueAfter(args, "--max-output-tokens"));
  if (!cap.ok) return usage(err, cap.message);
  const copies = parseSocietyRunMemberCopies(args, route); if (!copies.ok) return usage(err, copies.message); const copiesDirectory = copies.memberCopies !== undefined ? await societyRunCopiesDirectory(path.resolve(io.workspaceRoot ?? process.cwd()), valueAfter(args, "--copies-dir"), io.env) : undefined; if (copiesDirectory?.ok === false) return usage(err, copiesDirectory.message);
  const sandboxArg = (valueAfter(args, "--sandbox") ?? "auto") as SocietyRunSandboxMode;
  if (!SOCIETY_RUN_SANDBOX_MODES.includes(sandboxArg)) {
    return usage(err, `--sandbox must be auto, local or docker, not ${JSON.stringify(sandboxArg)}.`);
  }
  const explicitDockerImage = valueAfter(args, "--docker-image") ?? io.env.OMEGA_SOCIETY_DOCKER_IMAGE;
  const dockerImage = explicitDockerImage ?? "python:3.12-slim";

  try {
    resolveSocietyFanOutConcurrency(io.env);
  } catch (e) {
    return usage(err, e instanceof Error ? e.message : String(e));
  }

  const spec = valueAfter(args, "--model");
  const model = await io.resolveModel(spec, io.env);
  if (!model.ok) return usage(err, model.message);
  const modelId = societyRunModelId(spec, model);
  const unpriced = costBudgetUsd !== undefined ? societyRunModelUnpricedReason(model.provider, modelId) : undefined;
  if (unpriced !== undefined) {
    return usage(err, `--cost-budget-usd needs a model Omega has a price for, and ${JSON.stringify(modelId)} has none (${unpriced}); --token-budget bounds a run on any model.`);
  }
  // A model whose calls report no token usage (echo) gives a token budget nothing to count: refused, never silent.
  if (tokenBudget !== undefined && societyRunModelReportsNoUsage(model.provider)) {
    return usage(err, `--token-budget needs a model that reports its token usage, and ${JSON.stringify(modelId)} reports none, so the budget could never be measured; drop --token-budget, or use --cost-budget-usd.`);
  }
  const dockerRefusal = route === "tree" && sandboxArg === "docker" ? await (await import("./society/docker-preflight.js")).dockerUnavailable(io.env) : undefined;
  if (dockerRefusal !== undefined) return usage(err, dockerRefusal);
  const imageRefusal = route === "tree" && explicitDockerImage !== undefined && checksInDocker(sandboxArg, verifierEnvironment(io.env))
    ? await (await import("./society/docker-preflight.js")).dockerImageUnavailable(explicitDockerImage, io.env, () => { err.write(`  [society] pulling the Docker image ${maskForDisplay(explicitDockerImage)}\n`); })
    : undefined;
  if (imageRefusal !== undefined) return usage(err, imageRefusal);
  // One budget over every call of the run, on every route: the model is wrapped before any route sees it.
  const fromFlags = societyRunBudgetFromFlags({
    ...(tokenBudget !== undefined ? { tokenBudget } : {}),
    ...(costBudgetUsd !== undefined ? { costBudgetUsd } : {}),
  }), { spendCap, budgetLimits, said } = await (await import("./society/run-cap.js")).capOfSocietyRun({ provider: model.provider, fromFlags, route, maxAgents }); if (said !== undefined) io.stderr.write(said);
  const budget = budgetLimits !== undefined ? createSocietyRunBudget(budgetLimits, modelId, societyRunEndpoint(model.provider)) : undefined;
  const capped = cap.tokens !== undefined ? (await import("./chat/previous-default-model.js")).wrapEachDefault(model.provider, (each) => withMaxOutputTokens(each, cap.tokens!)) : model.provider;
  const work = (await import("./society/member-work.js")).createSocietyMemberWorkRecorder(modelId), provider = work.provider(budget?.wrap(capped) ?? capped);

  const screen = json || copies.memberCopies !== undefined ? undefined : await screenAtTerminal(io, goal, route, { maxAgents, maxSeconds, limitSeconds, memberTimeout, tokenBudget, costBudgetUsd });
  if (screen !== undefined) err = screen.stderr;
  let rootRollup: string | undefined;
  const onEvent = (event: SocietyEvent): void => {
    if (event.kind === "rollup") rootRollup = event.summary; // the root's rollup is the last one
    if (json || screen !== undefined) return;
    if (event.kind === "agent.start") err.write(`  [society] ${event.label} started${event.task !== undefined ? `: ${cutForDisplay(maskForDisplay(event.task).replace(/\s+/gu, " "), 100)}` : ""}\n`);
    if (event.kind === "agent.end") err.write(`  [society] ${event.agentId} ${event.ok ? "finished" : `failed: ${maskForDisplay(societyRunFailureReason(event.summary))}`}\n`);
  };

  const startedAt = Date.now(), files = route === "elastic" || copies.memberCopies !== undefined ? undefined : await import("./society/no-tools-route.js"), given = await files?.goalWithItsFiles(goal, path.resolve(io.workspaceRoot ?? process.cwd())); for (const line of files === undefined || given === undefined ? [] : files.filesNotice(route, given)) screen === undefined ? err.write(`society run: ${maskForDisplay(line)}\n`) : screen.note(maskForDisplay(line));
  const interruptController = new AbortController();
  let interrupted = false;
  const onSigint = (): void => {
    interrupted = true;
    interruptController.abort(new Error("interrupted by SIGINT"));
  };
  process.on("SIGINT", onSigint);
  let ran: RouteOutcome; let live = EMPTY_SOCIETY_TREE; const used = { inputTokens: 0, outputTokens: 0 }; const cards: MemberCopiesWatch = {}; // what Ctrl-C keeps: the tree so far and the usage
  try {
    ran = await countingEverything(() => runRoute(route, given?.goal ?? goal, files === undefined || given === undefined ? (screen?.provider(provider) ?? provider) : files.withFilesInEachCall(screen?.provider(provider) ?? provider, given), { io, work, ...(screen !== undefined ? { screen } : {}), ...societyRunMemberTimeout(memberTimeout ?? (copies.memberCopies !== undefined && maxSeconds === undefined && !canAnswerCards(io) ? UNATTENDED_MEMBER_SECONDS : undefined), maxSeconds), onUsage: (usage) => { used.inputTokens += usage.inputTokens ?? 0; used.outputTokens += usage.outputTokens ?? 0; }, maxAgents, ...(maxDepth !== undefined ? { maxDepth } : {}), maxWallClockMs: limitSeconds * 1000, budget, ...(given?.missing !== undefined ? { goalFiles: "missing" as const } : given?.files !== undefined ? { goalFiles: "along" as const } : {}), env: io.env, sandboxMode: sandboxArg, dockerImage, signal: interruptController.signal, ...(copies.width !== undefined ? { maxConcurrent: copies.width } : {}), ...(explicitDockerImage !== undefined ? { explicitDockerImage } : {}), ...(copies.memberCopies !== undefined ? { memberCopies: { ...copies.memberCopies, io, signal: interruptController.signal, watch: cards, ...(copiesDirectory?.directory !== undefined ? { copiesDirectory: copiesDirectory.directory } : {}) } } : {}) }, (event) => { live = foldSocietyEvent(live, event); onEvent(event); }));
  } catch (error) { if (!interrupted) screen?.end({ interrupted, delivered: false })(); if (!interrupted && json) return await societyRunFailed(out, err, { route, goal, model: model.provider.id, usage: used }, error, (report) => keepRun(io, { report, status: "failed", startedAt })); if (!interrupted) throw error; ran = interruptedSocietyRun(live, { ...used }); } finally { // fixed and tree throw on Ctrl-C: report the finished members' work, exit 130
    process.off("SIGINT", onSigint); cards.close?.();
  } const askable = canAnswerCards(io), copiesDelivered = !askable || ran.partsMissing === undefined || withMemberCopiesOutcome({ ...ran, deliverable: true }, cards, interrupted).deliverable; ran = askable ? withMemberCopiesOutcome(ran, cards, interrupted) : withUnattendedMemberCopies(ran, cards); if (files !== undefined && given?.missing !== undefined && !interrupted) ran = files.withoutItsFiles(ran, route, given.missing);
  const elapsedMs = Date.now() - startedAt;
  // A spent budget stopped the run, whatever the runner made of the calls it refused.
  const budgetStop = budget?.stopped();
  // The fixed and tree routes close with this text, and no deliverable, when the assembly read as working notes; the
  // fixed runner does not mark it (its `deliverable` stays true), so it is checked here.
  // The fixed route can append the plan-substitution notice to the working-notes refusal. It stays
  // non-deliverable with that notice. Echo is a plumbing provider, never evidence of a completed goal.
  const notesOnly = ran.text.trim().startsWith(societyWorkingNotesFinalAnswer()) || ran.text.trim() === "" || model.provider.id === "echo";
  const outcome: RouteOutcome = notesOnly && ran.deliverable
    ? { ...ran, deliverable: false, stopReason: "the assembled answer read as working notes, not a final answer" }
    : ran;
  const runnerReason = outcome.stopReason ?? (rootRollup !== undefined && rootRollup !== "assembled" ? rootRollup : undefined)
    ?? reasonInText(outcome.text);
  // A run that did not deliver stopped at its time limit when its runner says the wall clock ended it, or when it used
  // its whole time (the runner's own bound and the tree's deadline both fire at the limit).
  const atTimeLimit = !outcome.deliverable && outcome.copiesStopReason !== true
    && (outcome.timeLimit === true || WALL_CLOCK_REASON.test(runnerReason ?? "") || elapsedMs >= limitSeconds * 1000);
  const stoppedBy = budgetStop !== undefined ? societyRunBudgetStopText(budgetStop)
    : outcome.deliverable ? undefined
    : atTimeLimit ? societyRunTimeLimitStop(limitSeconds) : runnerReason ?? "no deliverable";
  const members = membersOf(outcome.tree).map((member) => ({ ...member, ...work.of(member.id) }));
  const report: SocietyRunReport = {
    route,
    goal,
    model: model.provider.id,
    members,
    // An elastic member is a lane of the goal ("member 1/3"), not a named role.
    roles: route === "elastic" ? outcome.parts ?? [] : [...new Set(members.map((member) => member.role))],
    result: outcome.text,
    deliverable: outcome.deliverable && budgetStop === undefined,
    ...(outcome.verification !== undefined
      ? {
        verified: outcome.verification.verified,
        unverified: !outcome.verification.verified,
        verification: outcome.verification
      }
      : {}),
    usage: { inputTokens: outcome.usage.inputTokens, outputTokens: outcome.usage.outputTokens },
    terminatedBy: stoppedBy ?? null, ...(outcome.unfinished !== undefined ? { unfinished: outcome.unfinished } : {}), ...(budgetStop !== undefined && budget?.inFlightAtStop() !== undefined ? { inFlightAtStop: budget.inFlightAtStop()! } : {}), ...(ran.memberCopies !== undefined ? { memberCopies: societyRunMemberCopiesReport(ran.memberCopies) } : {}), ...(outcome.plan !== undefined ? { plan: outcome.plan } : {}), spendCap
  };
  const sayHowItWent = screen?.end({ interrupted, delivered: report.deliverable, why: stoppedBy ?? outcome.partsMissing }), isBelow = sayHowItWent !== undefined && (out as Partial<NodeJS.WriteStream>).isTTY === true;
  const isDone = report.deliverable || (budgetStop === undefined && outcome.partsMissing !== undefined && !notesOnly && copiesDelivered), record = await keepRun(io, { report, status: interrupted ? "cancelled" : isDone ? "succeeded" : "failed", startedAt }, json ? err : undefined); out.write(json ? `${JSON.stringify({ ...report, record }, null, 2)}\n` : isBelow ? await formatSocietyRunBelowRows(report, out as Partial<NodeJS.WriteStream>, io.env) : formatSocietyRun(report)); sayHowItWent?.(isBelow ? out : undefined); if (outcome.plan?.failure !== undefined && !interrupted) err.write(`society run: the goal was not split among members: ${maskForDisplay(outcome.plan.failure.reason)}\n`); if (!json) err.write(recordLine(record));
  if (interrupted) return 130;
  if (budgetStop !== undefined) return SOCIETY_RUN_BUDGET_EXIT;
  // The run ended by itself with an answer that leaves parts of the goal out, or that was made without a plan: something was delivered, so it is no failure.
  // `deliverable` stays false, and stderr says what is missing.
  if (outcome.partsMissing === undefined || notesOnly || !copiesDelivered) return outcome.deliverable ? 0 : 1;
  err.write(`society run: the result is not complete: ${maskForDisplay(outcome.partsMissing).replace(/\s+/gu, " ").trim()}\n`);
  return 0;
}

/** What every route is given: `--max-agents` (when set), the whole run's wall clock in milliseconds and its budget. */
interface RouteLimits {
  readonly maxAgents: number | undefined;
  readonly maxWallClockMs: number;
  /** The run's budget, when one is set. Its model calls are already counted (the provider is wrapped); on `fixed`
   *  and `tree` it is also the society tree's work-block reason, so no subtask is dispatched once it is spent. */
  readonly budget: SocietyRunBudget | undefined;
  readonly env?: NodeJS.ProcessEnv;
  readonly sandboxMode?: SocietyRunSandboxMode;
  readonly dockerImage?: string;
  readonly explicitDockerImage?: string;
  readonly signal?: AbortSignal;
}

function isDockerDaemonReachable(): boolean {
  // One synchronous `docker info` (about 50 ms, up to 1.5 s) answers every run that starts within
  // DOCKER_PROBE_REUSE_MS of it: a burst of 1,000 tree runs in one process blocked the event loop for 50 s otherwise.
  const now = Date.now();
  if (dockerProbe !== undefined && now - dockerProbe.at < DOCKER_PROBE_REUSE_MS) return dockerProbe.reachable;
  let reachable = false;
  try {
    const probe = spawnSync("docker", ["info", "--format", "{{.ServerVersion}}"], {
      stdio: "ignore",
      timeout: 1500
    });
    reachable = probe.status === 0;
  } catch {
    reachable = false;
  }
  dockerProbe = { at: now, reachable };
  return reachable;
}

const DOCKER_PROBE_REUSE_MS = 10_000;
let dockerProbe: { readonly at: number; readonly reachable: boolean } | undefined;

export function createDockerVerifierSandbox(scratch: string, defaultImage: string, explicitImage?: string): Sandbox {
  const pythonSandbox = new DockerSandbox({ mode: "docker", root: scratch, image: explicitImage ?? defaultImage, network: "none", timeoutMs: 30_000 });
  if (explicitImage !== undefined) {
    return pythonSandbox;
  }
  const nodeSandbox = new DockerSandbox({ mode: "docker", root: scratch, image: "node:22-slim", network: "none", timeoutMs: 30_000 });
  const targetFor = (command: { readonly command: string }): DockerSandbox => {
    const cmd = command.command.trim();
    return cmd === "node" || cmd === "npx" || cmd === "npm" ? nodeSandbox : pythonSandbox;
  };
  return {
    mode: "docker",
    readFile: (target) => pythonSandbox.readFile(target),
    writeFile: (target, content) => pythonSandbox.writeFile(target, content),
    listFiles: (dir) => pythonSandbox.listFiles(dir),
    inspectCommand(command) {
      return targetFor(command).inspectCommand(command);
    },
    run(command) {
      return targetFor(command).run(command);
    }
  };
}

function createTreeVerifierSandbox(
  scratch: string,
  sandboxMode: SocietyRunSandboxMode,
  dockerImage: string,
  policy: ReturnType<typeof import("./chat/sandbox-policy.js").chatSandboxPolicy>,
  env: NodeJS.ProcessEnv,
  explicitDockerImage?: string
): Sandbox {
  return checksInDocker(sandboxMode, env)
    ? createDockerVerifierSandbox(scratch, dockerImage, explicitDockerImage)
    : new LocalSandbox({ ...policy, unattended: true });
}

/** Whether `--route tree` checks an answer's code in Docker: when it is named, and in `auto` when it runs and nothing asks for this machine. */
function checksInDocker(sandboxMode: SocietyRunSandboxMode, env: NodeJS.ProcessEnv): boolean {
  if (sandboxMode !== "auto") return sandboxMode === "docker";
  return env.OMEGA_SOCIETY_VERIFY_UNCONFINED !== "1" && env.OMEGA_SOCIETY_SANDBOX !== "local" && env.VITEST === undefined && isDockerDaemonReachable();
}

/** The environment the check reads its settings from: the run's, or this process's when the run's does not set the opt-in. */
function verifierEnvironment(env: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv {
  return env !== undefined && Object.hasOwn(env, "OMEGA_SOCIETY_VERIFY_UNCONFINED") ? env : process.env;
}

function summarizeTreeVerification(lang: RunnableLang, verdict: ExecutionVerdict): SocietyRunVerificationReport {
  if (verdict.verified === false) {
    const hint = lang === "python"
      ? "Pass --sandbox docker (when Docker is running) to execute python code blocks; OMEGA_SOCIETY_VERIFY_UNCONFINED=1 runs python locally on macOS and Linux 5.13+ only."
      : "Pass --sandbox docker (when Docker is running) or set OMEGA_SOCIETY_VERIFY_UNCONFINED=1 to execute bash/js code blocks.";
    return {
      status: "unverified",
      verified: false,
      executed: false,
      language: lang,
      reason: verdict.reason ?? `not run (${lang})`,
      hint
    };
  }
  if (!verdict.ok) {
    return {
      status: "failed",
      verified: false,
      executed: true,
      language: lang,
      reason: verdict.reason ?? `execution FAILED (${lang})`
    };
  }
  return {
    status: "passed",
    verified: true,
    executed: true,
    language: lang,
    reason: verdict.reason ?? `execution passed (${lang})`
  };
}

async function runRoute(
  route: SocietyRunRoute,
  goal: string,
  provider: ModelProvider,
  { maxAgents, maxDepth, maxConcurrent, maxWallClockMs, budget, env, sandboxMode = "auto", dockerImage = "python:3.12-slim", explicitDockerImage, memberCopies, signal, onUsage, io, work, perSubtaskMs, screen, goalFiles }: RouteLimits,
  tellEvent: (event: SocietyEvent) => void
): Promise<RouteOutcome> {
  const blocked = budget !== undefined ? { getWorkBlockReason: budget.blockReason } : {}; const treeAgents = maxAgents !== undefined || maxDepth !== undefined ? { budget: { ...(maxAgents !== undefined ? { maxAgents } : {}), ...(maxDepth !== undefined ? { maxDepth } : {}) } } : {}; const width = { ...(maxConcurrent !== undefined ? { maxConcurrentSubtasks: maxConcurrent } : {}), ...(perSubtaskMs !== undefined ? { perSubtaskMs } : memberCopies === undefined ? { perSubtaskMs: UNATTENDED_MEMBER_SECONDS * 1000 } : {}) }; const copies = memberCopies !== undefined ? await societyRunMemberCopiesOptions(memberCopies, provider, maxWallClockMs) : undefined, copying = copies !== undefined ? { ...copies, workerExecutor: work.fixedRunner(copies.workerExecutor) } : {}; // --member-copies: tool-capable members in their own copies, one card at the end
  const parts = route === "elastic" ? undefined : await memberParts(goal, path.resolve(io?.workspaceRoot ?? process.cwd()), goalFiles), onEvent = parts?.telling(tellEvent) ?? tellEvent, watched = parts === undefined ? {} : { afterMemberTask: parts.afterMemberTask, onStreamEvent: parts.watching(screen?.onStreamEvent) }; if (route === "fixed") {
    const { runSocietyChatTurn } = await import("./society/society-turn.js");
    const result = await runSocietyChatTurn({ text: goal, provider, onEvent, ...watched, maxWallClockMs, ...blocked, ...(onUsage !== undefined ? { spend: { add: onUsage, blockReason: () => undefined, isCapped: () => true } } : {}),
      ...(signal !== undefined ? { signal } : {}), ...treeAgents, ...width, ...copying });
    const deadline = result.execution?.["outcome"] === "deadline";
    return parts!.judged({ text: result.text, tree: result.tree, usage: result.usage, deliverable: result.deliverable !== false,
      ...(deadline ? { timeLimit: true } : result.partsMissing !== undefined ? { partsMissing: result.partsMissing } : {}), ...(result.unfinished !== undefined ? { unfinished: result.unfinished } : {}), ...(result.memberCopies !== undefined ? { memberCopies: result.memberCopies } : {}) });
  }
  if (route === "elastic") {
    const { runElasticSocietyChatTurn } = await import("./society/elastic-turn.js");
    // As omega chat's elastic route: the decomposition sets the members, at most --max-agents of them, and at most
    // --max-concurrent-subtasks run at once; a spent budget starts no further member.
    const atOnce = maxConcurrent ?? societyRunConcurrency(maxAgents, env); const told = screen === undefined ? undefined : (await import("./society/elastic-stream-events.js")).elasticStreamEvents(screen.onStreamEvent); const memberRunner = io !== undefined ? work.elasticRunner(societyRunElasticMemberRunner(io, provider, screen, told?.runId)) : undefined; const goalNeedsWorkspace = io !== undefined && (await import("./society/member-output-check.js")).societyGoalNeedsWorkspace(goal, path.resolve(io.workspaceRoot ?? process.cwd())); // members read and search the workspace, as chat's; only on a goal that needs it is a member's "no access" read as unable
    const result = await runElasticSocietyChatTurn({ text: goal, provider, onEvent: told === undefined ? onEvent : (event) => { told(event); onEvent(event); }, ...(told !== undefined ? { onTasks: (tasks: number) => screen?.onTasks(told.runId, tasks) } : {}), minimumIndependentMembers: 1, splitByParts: true, goalNeedsWorkspace, spend: { blockReason: () => budget?.blockReason()?.replace(/^stopped at the /u, ""), isCapped: () => true }, ...(memberRunner !== undefined ? { memberRunner } : {}),
      deadlineMs: maxWallClockMs, ...(signal !== undefined ? { signal } : {}), ...(maxAgents !== undefined ? { maxMembers: maxAgents } : {}), ...(atOnce !== undefined ? { maxConcurrent: atOnce } : {}) });
    return { text: result.text, tree: result.tree, usage: result.usage, deliverable: result.deliverable !== false, ...(result.unfinished !== undefined ? { unfinished: result.unfinished } : {}), ...(result.partsMissing !== undefined ? { partsMissing: result.partsMissing } : {}), ...(result.elasticPlan !== undefined ? { plan: societyRunPlan(result.elasticPlan, result.planFailure), parts: result.elasticPlan.parts ?? [] } : {}) };
  }
  const [{ runSociety }, { createExecutionVerifier, extractRunnableBlock }, { createUsageCountingProvider }, { chatSandboxPolicy }] = await Promise.all([
    import("./society/run-society.js"),
    import("./society/execution-verifier.js"),
    import("./society/usage-counter.js"),
    import("./chat/sandbox-policy.js")
  ]);
  const counted = createUsageCountingProvider(provider, onUsage === undefined ? undefined : (usage) => { if (usage !== undefined) onUsage(usage); });
  const scratch = await mkdtemp(path.join(tmpdir(), "omega-society-verify-"));
  try {
    const verifierEnv = verifierEnvironment(env);
    const verifierSandbox = createTreeVerifierSandbox(
      scratch,
      sandboxMode,
      dockerImage,
      chatSandboxPolicy(scratch),
      verifierEnv,
      explicitDockerImage
    );
    const rawVerifyNode = createExecutionVerifier(verifierSandbox, {
      env: verifierEnv
    });
    const recordedVerdicts: Array<{ readonly lang: RunnableLang; readonly artifact: string; readonly verdict: ExecutionVerdict }> = [];
    const verifyNode: typeof rawVerifyNode = async (input) => {
      const verdict = await rawVerifyNode(input);
      const block = input.artifact.split("\n---\n").reverse().map(extractRunnableBlock).find((b) => b !== undefined);
      if (block !== undefined) {
        recordedVerdicts.push({ lang: block.lang, artifact: input.artifact, verdict });
      }
      return verdict;
    };
    const result = await runSociety({ text: goal }, { provider: counted, verifyNode, ...watched, maxWallClockMs, ...blocked,
      ...(signal !== undefined ? { signal } : {}), ...treeAgents, ...width, ...copying }, onEvent);
    let verification: SocietyRunVerificationReport | undefined;
    const finalBlock = result.text.split("\n---\n").reverse().map(extractRunnableBlock).find((b) => b !== undefined);
    if (finalBlock !== undefined) {
      const matching = [...recordedVerdicts].reverse().find((entry) => entry.artifact === result.text);
      const finalVerdict = matching?.verdict ?? await rawVerifyNode({ goal, artifact: result.text, nodeId: "final", depthRemaining: 0 });
      verification = summarizeTreeVerification(finalBlock.lang, finalVerdict);
    } else if (recordedVerdicts.length > 0) {
      const last = recordedVerdicts.at(-1)!;
      if (last.verdict.verified === false || !last.verdict.ok) {
        verification = summarizeTreeVerification(last.lang, last.verdict);
      }
    }
    const verificationFailed = verification?.status === "failed";
    const deliverable = !verificationFailed && result.stoppedEarly === undefined && result.text.trim().length > 0;
    const stopReason = verificationFailed && verification?.reason !== undefined
      ? verification.reason
      : result.stoppedEarly;
    return parts!.judged({
      text: withSocietyRunUnfinished(withSocietyMemberCopiesStatus(result.text, result.memberCopies), result.unfinished), ...(result.unfinished !== undefined ? { unfinished: result.unfinished } : {}),
      tree: result.tree,
      usage: counted.totals(),
      deliverable,
      ...(verification !== undefined ? { verification } : {}),
      ...(stopReason !== undefined ? { stopReason } : {}), ...(!verificationFailed && result.finishedWithoutPlan === true && result.stoppedEarly !== undefined ? { partsMissing: result.stoppedEarly } : {}),
      ...(result.memberCopies !== undefined ? { memberCopies: result.memberCopies } : {})
    });
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/** The text `omega society run` prints without `--json`. */
export function formatSocietyRun(report: SocietyRunReport): string {
  const lines = [
    `Society run  [route: ${report.route}]`,
    `  Goal        : ${report.goal}`,
    `  Model       : ${report.model}`,
    `  Members (${report.members.length})${report.members.length === 0 ? "  : none ran" : ":"}`
  ];
  const shown = report.members.slice(0, SOCIETY_RUN_MEMBER_ROWS), width = Math.max(0, ...shown.map((member) => member.role.length));
  if (report.members.length > shown.length) lines.push(`    (the first ${shown.length}; --json lists all ${report.members.length})`);
  for (const member of shown) lines.push(`    ${member.role.padEnd(width)}  ${member.id}  ${member.status}${member.reason !== undefined ? ` (${maskForDisplay(member.reason)})` : ""}`);
  const verificationLines: string[] = [];
  if (report.verification !== undefined) {
    if (report.verification.status === "unverified") {
      verificationLines.push(`  Verified    : no — code not run: ${report.verification.reason}`);
      if (report.verification.hint !== undefined) {
        verificationLines.push(`  Hint        : ${report.verification.hint}`);
      }
    } else if (report.verification.status === "failed") {
      verificationLines.push(`  Verified    : failed — ${report.verification.reason}`);
    } else {
      verificationLines.push(`  Verified    : yes (${report.verification.reason})`);
    }
  }
  const terminatedText = report.terminatedBy
    ?? (report.verification?.status === "unverified"
      ? "no (result returned, unverified — code not run)"
      : "no (the run delivered its result)");
  lines.push(
    `  Roles       : ${report.roles.length > 0 ? cutForDisplay(report.roles.join(report.route === "elastic" ? "; " : ", "), 300) : "none"}`,
    `  Usage       : ${report.usage.inputTokens} input tokens, ${report.usage.outputTokens} output tokens`, ...(report.plan !== undefined ? [`  Plan        : ${societyRunPlanLine(report.plan)}`] : []),
    ...(report.inFlightAtStop !== undefined && report.inFlightAtStop.calls > 0 ? [inFlightLine(report.inFlightAtStop)] : []),
    ...verificationLines,
    `  Terminated  : ${terminatedText}`,
    "",
    "Result:",
    maskForDisplay(report.result).trimEnd(), // masked whole BEFORE trimming: a registered value ending in whitespace keeps its spelling (review R32S10-SEC-FINAL-ANSWER-TRIM-RELEASES-A-REGISTERED-START)
    ""
  );
  return lines.join("\n");
}

/** The Terminated line's companion at a spent budget: the calls already sent, which the stop and Usage do not count. */
function inFlightLine(inFlight: SocietyRunBudgetInFlight): string {
  const calls = inFlight.calls === 1 ? "1 model call was" : `${inFlight.calls} model calls were`;
  return `  In flight   : ${calls} already sent when the budget was spent; stopped and not in Usage, but a provider may still bill them (prompts about ${inFlight.estimatedInputTokens} input tokens)`;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskEchoedSpan } from "./environment-variable-name.js";

// Display cuts are masked as cut. Imported last (hoisted) so the lines above keep their numbers.
import { cutForDisplay, maskForDisplay } from "./display-cut.js";

/** `confirm`, `isTty` and `workspaceRoot`, merged into the `SocietyRunIo` declared above (declared here so the cited lines keep their numbers). */
export interface SocietyRunIo {
  /** With `--member-copies`: answers every approval card (the members' writes and commands, and the end-of-run card). */
  readonly confirm?: ChatCommandIo["confirm"];
  /** With `--member-copies`: whether a person can answer a card at this terminal. Default: stdin and stderr are terminals and `CI` is not set. */
  readonly isTty?: boolean;
  /** With `--member-copies`: where the cards are shown and answered. Default: standard input and standard error. */
  readonly terminal?: CodeWorkerApprovalTerminal;
  /** With `--member-copies`: the directory the run's changes are applied to. Default the working directory. */
  readonly workspaceRoot?: string;
}

/** `memberCopies`, merged into the `SocietyRunReport` declared above (declared here so the cited lines keep their numbers). */
export interface SocietyRunReport {
  /** With `--member-copies`: what reached this directory, the conflicts, what was kept, and the status line. */
  readonly memberCopies?: {
    readonly runId: string;
    readonly approved: boolean;
    readonly applied: readonly string[];
    readonly conflicts: readonly string[]; /** For each conflict, the path and the members that changed it. */ readonly conflictNotes: readonly string[];
    /** Changes that were not applied (a file changed here meanwhile included) or not merged into the staged copy, with why. */
    readonly notApplied: readonly { readonly path: string; readonly reason: string }[];
    readonly kept: string | null;
    readonly status: string;
  };
}

interface RouteOutcome {
  /** With `--member-copies`: the run's member-copies outcome. */
  readonly memberCopies?: SocietyMemberCopiesOutcome;
  /** With `--member-copies`: `stopReason` says how the copies ended, so the time the run took does not replace it. */
  readonly copiesStopReason?: true;
}

/** What a `--member-copies` run leaves for its report, whichever way the runner ends. */
interface MemberCopiesWatch {
  settled?: SocietyMemberCopiesOutcome;
  refused?: () => number;
  failedWrites?: () => number;
  close?: () => void;
  /** Whether the run's time limit has passed: it closes the end-of-run card. */
  timeUp?: () => boolean;
}

/** The whole-run limit with `--member-copies`, on `fixed` and `tree`: the time spent waiting for the user's answers counts. */
export const SOCIETY_RUN_MEMBER_COPIES_DEFAULT_SECONDS = 1_800;

/** With nobody to answer, no card is waited for, so a member's part has a minute, as without copies. */
const UNATTENDED_MEMBER_SECONDS = 60;

/** Whether anyone can answer a card: a host's `confirm`, or a person at the terminal (a CI run has none, terminal or not). */
function canAnswerCards(io: SocietyRunIo): boolean {
  return io.confirm !== undefined || cardsAtTerminal(io);
}

function cardsAtTerminal(io: SocietyRunIo): boolean {
  const { stdin, stdout } = io.terminal ?? { stdin: process.stdin, stdout: process.stderr };
  return io.isTty ?? (!ciEnvironment(io.env) && stdin.isTTY === true && stdout.isTTY === true);
}

/**
 * The run with its copies' outcome, also when a time limit or Ctrl-C stopped the runner after the copies settled. A run
 * whose members proposed changes did not deliver when none, or only part of what was approved, reached the directory: it says why, and exits 1. A refused
 * write or command counts as proposed (a command can write files), and so does a write that failed. A run that proposed no change keeps its runner's
 * verdict, as a run without `--member-copies` does.
 */
function withMemberCopiesOutcome(ran: RouteOutcome, watch: MemberCopiesWatch, interrupted: boolean): RouteOutcome {
  const settled = ran.memberCopies ?? watch.settled;
  if (settled === undefined) return ran;
  const refused = watch.refused?.() ?? 0;
  const memberCopies = settled.applied.length > 0 && refused > 0
    ? { ...settled, status: `${settled.status} ${refusedText(refused)}.` } : settled;
  const text = withStatus(ran.text, settled, memberCopies);
  const conflicts = new Set(memberCopies.conflicts.map((conflict) => conflict.path)).size;
  const vague = /^(?:the team stopped early \()?(?:failed|partial)?\)?$/u.test(ran.stopReason ?? reasonInText(ran.text) ?? "");
  // Work that is not in the directory: a run that applied the rest did not deliver all of it. A staged copy that was
  // kept whole (a deny, the limit) has its own reason.
  const missed = memberCopies.applied.length > 0 || memberCopies.kept === undefined
    ? new Set(societyMemberCopiesNotApplied(memberCopies).map((failure) => failure.path)).size : 0;
  if (!interrupted && ran.timeLimit !== true && (ran.deliverable ? missed > 0 : conflicts + missed > 0 && vague)) {
    const left = [...(conflicts > 0 ? [`${files(conflicts)} had conflicts${memberCopies.conflicts.some((conflict) => memberCopies.applied.includes(conflict.path)) ? "" : ` and ${conflicts === 1 ? "was" : "were"} left as in your tree`}`] : []), ...(missed > 0 ? [`${files(missed)} could not be applied`] : [])].join(", and ");
    return { ...ran, text, memberCopies, deliverable: false, copiesStopReason: true, stopReason: memberCopies.applied.length > 0
      ? `applied ${files(memberCopies.applied.length)}, but ${left}` : `nothing was applied to this directory: ${left}` };
  }
  // The limit cannot end a run after its changes were applied, so the time it took is not why it did not deliver.
  if (memberCopies.applied.length > 0) return { ...ran, text, memberCopies, ...(ran.timeLimit !== true ? { copiesStopReason: true as const } : {}) };
  if (!ran.deliverable) return { ...ran, text, memberCopies };
  if (memberCopies.kept !== undefined && !interrupted && watch.timeUp?.() === true) return { ...ran, text, memberCopies, deliverable: false, timeLimit: true };
  const failed = watch.failedWrites?.() ?? 0;
  const lost = [
    ...(refused > 0 ? [refusedText(refused)] : []),
    ...(failed > 0 ? [`${failed} member ${failed === 1 ? "write" : "writes"} failed`] : []),
  ];
  const why = memberCopies.kept !== undefined ? "the staged changes were not applied"
    : lost.length > 0 ? `${lost.join(", ")} and no file changed`
    : undefined;
  if (why === undefined) return { ...ran, text, memberCopies };
  return { ...ran, text, memberCopies, deliverable: false, copiesStopReason: true,
    stopReason: interrupted ? SOCIETY_RUN_INTERRUPTED : `nothing was applied to this directory: ${why}` };
}

/**
 * A `--member-copies` run with nobody to answer, such as a script: each write and command that asks is refused, the
 * change card is not approved, and the runner's verdict stays, so the run exits as it did before the cards worked.
 */
function withUnattendedMemberCopies(ran: RouteOutcome, watch: MemberCopiesWatch): RouteOutcome {
  const settled = ran.memberCopies ?? watch.settled;
  const refused = watch.refused?.() ?? 0;
  if (settled === undefined) return ran;
  const memberCopies = refused === 0 ? settled
    : { ...settled, status: `${settled.status} ${refusedText(refused)}, as nobody could approve ${refused === 1 ? "it" : "them"} here.` };
  return { ...ran, text: withStatus(ran.text, settled, memberCopies), memberCopies };
}

/** `text` with the status line of `next` in place of the one of `settled`. */
function withStatus(text: string, settled: SocietyMemberCopiesOutcome, next: SocietyMemberCopiesOutcome): string {
  return text.includes(settled.status) ? text.replace(settled.status, () => next.status) : withSocietyMemberCopiesStatus(text, next);
}

function refusedText(count: number): string {
  return `${count} member ${count === 1 ? "write or command was" : "writes or commands were"} refused`;
}

function files(count: number): string {
  return `${count} ${count === 1 ? "file" : "files"}`;
}

interface RouteLimits {
  /** With `--member-copies`: the width, the run's io (its cards), its signal, what the report reads, the folder the copies go under and the size limits. */
  readonly memberCopies?: { readonly width: number | undefined; readonly io: SocietyRunIo; readonly signal: AbortSignal; readonly watch: MemberCopiesWatch; readonly copiesDirectory?: string; readonly limits?: SocietyMemberCopiesLimits };
}

/** `--max-concurrent-subtasks <n>` (any width; 2 to 32 with `--member-copies`), checked before any model is resolved. */
function parseSocietyRunMemberCopies(args: readonly string[], route: SocietyRunRoute):
  | { readonly ok: true; readonly memberCopies?: { readonly width: number | undefined; readonly limits?: SocietyMemberCopiesLimits }; readonly width?: number }
  | { readonly ok: false; readonly message: string } {
  const on = args.includes("--member-copies");
  const raw = valueAfter(args, "--max-concurrent-subtasks"); const limits = societyRunCopiesLimits(args); if (!limits.ok) return limits; if (!on && (limits.given || args.includes("--copies-dir"))) return { ok: false, message: "--copies-dir, --copies-max-files and --copies-max-mb need --member-copies." };
  if (!on) {
    const width = parseSocietyRunCount(raw, false);
    if (Number.isNaN(width)) return { ok: false, message: `--max-concurrent-subtasks needs a whole number of members at once of at least 1, not ${JSON.stringify(raw)}.` };
    return width === undefined ? { ok: true } : { ok: true, width };
  }
  if (route === "elastic") return { ok: false, message: "--member-copies needs --route fixed or --route tree; elastic members read and search the workspace and change nothing." };
  const width = parseSocietyMemberCopiesWidth(raw);
  if (Number.isNaN(width)) {
    return { ok: false, message: `--max-concurrent-subtasks needs a whole number from ${SOCIETY_MEMBER_COPIES_MIN_WIDTH} to ${SOCIETY_MEMBER_COPIES_MAX_WIDTH}, not ${JSON.stringify(raw)}.` };
  }
  return { ok: true, memberCopies: { width, ...(limits.limits !== undefined ? { limits: limits.limits } : {}) } };
}

/** The society options of a `--member-copies` run: the flag, the width, this directory, the members and the card. */
async function societyRunMemberCopiesOptions(copies: NonNullable<RouteLimits["memberCopies"]>, provider: ModelProvider, maxWallClockMs: number): Promise<{
  readonly memberCopies: true;
  readonly maxConcurrentSubtasks?: number;
  readonly workspaceRoot: string;
  readonly workerExecutor: FixedSocietyMemberRunner;
  readonly confirmMemberCopies?: (request: ChatConfirmRequest) => Promise<boolean>; readonly memberCopiesDirectory?: string; readonly memberCopiesLimits?: SocietyMemberCopiesLimits;
  readonly onMemberCopiesSettled: (outcome: SocietyMemberCopiesOutcome) => void;
}> {
  const { createSocietyRunMemberCopies } = await import("./society/member-copies-runtime.js");
  const workspaceRoot = path.resolve(copies.io.workspaceRoot ?? process.cwd());
  const isTty = cardsAtTerminal(copies.io);
  const limit = AbortSignal.timeout(maxWallClockMs);
  const members = createSocietyRunMemberCopies({
    provider,
    workspaceRoot,
    io: { stdout: copies.io.stderr as NonNullable<ChatCommandIo["stdout"]>, env: copies.io.env, isTty, ...(copies.io.confirm !== undefined ? { confirm: copies.io.confirm } : {}) },
    isTty, ...(copies.copiesDirectory !== undefined ? { copiesDirectory: copies.copiesDirectory } : {}),
    signal: AbortSignal.any([copies.signal, limit]),
    ...(copies.io.terminal !== undefined ? { terminal: copies.io.terminal } : {}),
  });
  Object.assign(copies.watch, { refused: members.refused, failedWrites: members.failedWrites, close: members.close, timeUp: () => limit.aborted });
  return {
    memberCopies: true, ...(copies.copiesDirectory !== undefined ? { memberCopiesDirectory: copies.copiesDirectory } : {}), ...(copies.limits !== undefined ? { memberCopiesLimits: copies.limits } : {}),
    ...(copies.width !== undefined ? { maxConcurrentSubtasks: copies.width } : {}),
    workspaceRoot,
    workerExecutor: members.workerExecutor,
    ...(canAnswerCards(copies.io) ? { confirmMemberCopies: members.confirm } : {}),
    onMemberCopiesSettled: (outcome) => { copies.watch.settled = outcome; },
  };
}

function societyRunMemberCopiesReport(outcome: SocietyMemberCopiesOutcome): NonNullable<SocietyRunReport["memberCopies"]> {
  return {
    runId: outcome.runId,
    approved: outcome.approved,
    applied: outcome.applied,
    conflicts: [...new Set(outcome.conflicts.map((conflict) => conflict.path))], conflictNotes: outcome.conflicts.map((conflict) => conflict.note),
    notApplied: societyMemberCopiesNotApplied(outcome),
    kept: outcome.kept ?? null,
    status: outcome.status,
  };
}

/** What a run stopped by Ctrl-C says stopped it, in its result and its `terminatedBy`. */
const SOCIETY_RUN_INTERRUPTED = "interrupted by Ctrl-C (SIGINT)";

/**
 * The outcome of a run that Ctrl-C stopped while its runner threw (the fixed and tree runners throw on an outer abort;
 * elastic returns its own partial result). It is rebuilt from the events the run streamed: members still running are
 * closed as failed with the interrupt as their reason, and the result is the work of each member that finished (its
 * completion summary, as the runner reported it), or says that none finished.
 */
function interruptedSocietyRun(live: SocietyTree, usage: RouteOutcome["usage"]): RouteOutcome {
  let tree = live;
  for (const node of live.nodes.values()) {
    for (const agent of node.agents) {
      if (agent.status === "running") tree = foldSocietyEvent(tree, { kind: "agent.end", nodeId: node.id, agentId: agent.id, ok: false, summary: SOCIETY_RUN_INTERRUPTED, at: Date.now() });
    }
  }
  const agents = [...tree.nodes.values()].flatMap((node) => node.agents);
  const finished = agents.filter((agent) => agent.status === "ok");
  const stop = `I stopped before completing the answer: ${SOCIETY_RUN_INTERRUPTED}.`;
  const parts = finished.map((agent) => `### ${agent.label} (${agent.id})\n\n${(agent.activity ?? "(no output recorded)").trim()}`);
  const text = agents.length === 0 ? stop
    : finished.length === 0 ? `${stop}\n\nPartial result: no member finished before the interrupt.`
    : `${stop}\n\nPartial result: the work ${finished.length} of ${agents.length} members finished before the interrupt.\n\n${parts.join("\n\n")}`;
  return { text, tree: foldSocietyEvent(tree, { kind: "final", text }), usage, deliverable: false, stopReason: SOCIETY_RUN_INTERRUPTED };
}

interface RouteLimits {
  /** Told each model call's usage as the route records it, so a run Ctrl-C stops still reports what it used. */
  readonly onUsage?: (usage: ModelUsage) => void;
}

// Imports for the Ctrl-C partial report, at the end so the cited lines above do not move.
import type { ModelUsage } from "@omega/core";
import { EMPTY_SOCIETY_TREE } from "./society/contract.js";
import { foldSocietyEvent } from "./society/fold-tree.js";

// Imports for --member-copies, at the end so the cited lines above do not move.
import type { ChatCommandIo, ChatConfirmRequest } from "./chat/types.js";
import type { CodeWorkerApprovalTerminal } from "./code-worker-forged-tool-approval.js";
import type { FixedSocietyMemberRunner } from "./society/tool-member-runner.js";
import {
  parseSocietyMemberCopiesWidth,
  SOCIETY_MEMBER_COPIES_MAX_WIDTH,
  SOCIETY_MEMBER_COPIES_MIN_WIDTH,
  societyMemberCopiesNotApplied, withSocietyMemberCopiesStatus,
  type SocietyMemberCopiesOutcome,
} from "./society/member-copies.js";

/** A failed member's reason, on one line: its completion summary (without a leading "member failed:"), else that none was reported. */
function societyRunFailureReason(summary: string | undefined): string {
  const line = summary?.replace(/^\s*member failed:\s*/iu, "").replace(/\s+/gu, " ").trim();
  return line === undefined || line === "" ? "no reason reported" : cutForDisplay(line, 160);
}

interface RouteLimits {
  /** `--max-concurrent-subtasks` without `--member-copies`: the members that work at the same time. */
  readonly maxConcurrent?: number;
}

/**
 * A count flag's value: undefined when absent; a whole number of at least 1; with `unlimited` allowed, `unlimited` or
 * `0` as {@link SOCIETY_RUN_UNLIMITED}; NaN for anything else (empty, negative, a fraction, words, or past 2^53).
 */
export function parseSocietyRunCount(raw: string | undefined, unlimited: boolean): number | undefined {
  if (raw === undefined) return undefined;
  if (unlimited && (raw === "unlimited" || raw === "0")) return SOCIETY_RUN_UNLIMITED;
  return /^[1-9][0-9]*$/u.test(raw) && Number.isSafeInteger(Number(raw)) ? Number(raw) : Number.NaN;
}

/**
 * How many elastic members work at once without `--max-concurrent-subtasks`: `OMEGA_SOCIETY_FAN_OUT_CONCURRENCY` when
 * set; `--max-agents` itself up to 32, as before; above 32 or unlimited, min(32, 2 x the CPUs); without `--max-agents`,
 * undefined, the elastic turn's own default (4).
 */
export function societyRunConcurrency(maxAgents: number | undefined, env: NodeJS.ProcessEnv | undefined, cpus = availableParallelism()): number | undefined {
  if ((env?.OMEGA_SOCIETY_FAN_OUT_CONCURRENCY ?? "").trim().length > 0) return resolveSocietyFanOutConcurrency(env);
  if (maxAgents === undefined) return undefined;
  return maxAgents <= OMEGA_FAN_OUT_MAX_CONCURRENCY ? maxAgents : Math.min(OMEGA_FAN_OUT_MAX_CONCURRENCY, 2 * cpus);
}

interface RouteLimits {
  /** `--max-depth` on fixed and tree: how deep the society tree may nest teams (`Infinity` for no limit). */
  readonly maxDepth?: number;
}

/** `--max-depth`: undefined when absent; a whole number of at least 0; `unlimited` as Infinity; NaN for anything else. */
export function parseSocietyRunDepth(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  if (raw === "unlimited") return Number.POSITIVE_INFINITY;
  return /^(?:0|[1-9][0-9]*)$/u.test(raw) && Number.isSafeInteger(Number(raw)) ? Number(raw) : Number.NaN;
}

interface RouteLimits {
  /** The run's io: on elastic, the members' workspace (`workspaceRoot`) and the cards of their tools. */
  readonly io?: SocietyRunIo;
}

/**
 * The elastic members of a run: omega chat's tool-capable elastic runner, reading and searching the workspace. Its
 * tool runtime is loaded when the first member starts, so a run that starts none never loads it.
 */
function societyRunElasticMemberRunner(io: SocietyRunIo, provider: ModelProvider, screen?: SocietyRunScreen, runId?: string): ElasticMemberRunner {
  let runner: Promise<ElasticMemberRunner> | undefined;
  return async (member) => {
    runner ??= import("./society/member-copies-runtime.js").then(({ createSocietyRunElasticMembers }) => {
      const isTty = io.isTty ?? (process.stdin.isTTY === true && process.stderr.isTTY === true);
      return createSocietyRunElasticMembers({
        provider,
        workspaceRoot: path.resolve(io.workspaceRoot ?? process.cwd()),
        io: { stdout: (screen?.stderr ?? io.stderr) as NonNullable<ChatCommandIo["stdout"]>, env: io.env, isTty, ...(io.confirm !== undefined ? { confirm: io.confirm } : {}) },
        isTty,
        ...(screen !== undefined ? { watch: screen.watch, whileAsking: screen.whileAsking } : {}), ...(runId !== undefined ? { runId } : {}),
      });
    });
    return await (await runner)(member);
  };
}

import type { ElasticMemberRunner } from "./society/elastic-turn.js";

/** On elastic: the members the plan started, the most `--max-agents` allowed (null: no limit), and the planner's reason. */
export interface SocietyRunPlan {
  readonly members: number;
  readonly maxAgents: number | null;
  readonly why?: string;
}

export interface SocietyRunReport {
  /** On elastic: how wide the plan was and why (see {@link SocietyRunPlan}). */
  readonly plan?: SocietyRunPlan;
}

interface RouteOutcome {
  readonly plan?: SocietyRunPlan;
}

function societyRunPlan(plan: { readonly members: number; readonly maxMembers: number; readonly why?: string }, failure?: ElasticPlanFailure): SocietyRunPlan {
  return { members: plan.members, maxAgents: Number.isFinite(plan.maxMembers) ? plan.maxMembers : null, ...(plan.why !== undefined ? { why: plan.why } : {}), ...(failure !== undefined ? { failure } : {}) };
}

/** The text report's Plan line: "3 members of 16 allowed: <why>". */
function societyRunPlanLine(plan: SocietyRunPlan): string {
  const width = `${plan.members} member${plan.members === 1 ? "" : "s"}${plan.maxAgents !== null ? ` of ${plan.maxAgents} allowed` : ""}`;
  return plan.failure !== undefined ? `${width}, not split: ${maskForDisplay(plan.failure.reason)}` : plan.why !== undefined ? `${width}: ${maskForDisplay(plan.why)}` : width;
}

interface RouteLimits {
  /** Fixed and tree: how long one member may work (`--member-timeout`, else `--max-seconds`), in milliseconds. */
  readonly perSubtaskMs?: number;
}

interface RouteOutcome {
  /** The run ended by itself with an answer, and only this is missing: parts of the goal (elastic), or a plan, whose call failed (fixed and tree). */
  readonly partsMissing?: string;
  /** On elastic: each member's part of the goal, the run's `roles`. */
  readonly parts?: readonly string[];
}

/**
 * How long one member of a fixed or tree run may work: `--member-timeout`, else the whole run's `--max-seconds`, else
 * 60 s (`UNATTENDED_MEMBER_SECONDS`). Before, it was always 60 s, so a member of a 900 s run timed out after a minute.
 */
function societyRunMemberTimeout(memberTimeout: number | undefined, maxSeconds: number | undefined): { readonly perSubtaskMs?: number } {
  const seconds = memberTimeout ?? maxSeconds;
  return seconds === undefined ? {} : { perSubtaskMs: Math.min(seconds * 1000, 2_147_483_647) };
}

/** `--goal <text>`, or the text of `--goal-file <path>` (for a goal too long for one argument); never both. */
async function societyRunGoal(args: readonly string[]): Promise<{ readonly ok: true; readonly goal: string | undefined } | { readonly ok: false; readonly message: string }> {
  const file = valueAfter(args, "--goal-file");
  if (file === undefined) return { ok: true, goal: valueAfter(args, "--goal") };
  if (args.includes("--goal")) return { ok: false, message: "pass --goal <text> or --goal-file <path>, not both." };
  try {
    const goal = await readFile(file, "utf8");
    return goal.trim() === "" ? { ok: false, message: `--goal-file ${JSON.stringify(file)} is empty.` } : { ok: true, goal };
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error ? String((error as { readonly code?: unknown }).code) : "unreadable";
    return { ok: false, message: `--goal-file ${JSON.stringify(file)} could not be read (${code}).` };
  }
}

/**
 * A run that failed before it had a result (its member copies could not be made, say), under `--json`: the error is
 * printed as the report's `error`, with `deliverable: false`, so stdout always holds one JSON report; exit 1.
 */
async function societyRunFailed(out: SocietyRunIo["stdout"], err: SocietyRunIo["stderr"], run: { readonly route: SocietyRunRoute; readonly goal: string; readonly model: string; readonly usage: SocietyRunReport["usage"] }, error: unknown, keep: (report: SocietyRunReport) => Promise<SocietyRunRecordPlace | null>): Promise<number> {
  const message = maskEchoedSpan(error instanceof Error ? error.message : String(error));
  err.write(`society run: ${message}\n`);
  const report: SocietyRunReport & { readonly error: string } = { ...run, usage: { ...run.usage }, members: [], roles: [], result: "", deliverable: false, terminatedBy: `the run failed: ${message}`, error: message };
  out.write(`${JSON.stringify({ ...report, record: await keep(report) }, null, 2)}\n`);
  return 1;
}


/**
 * `--copies-max-files <n>` and `--copies-max-mb <n>`: the most files and megabytes a workspace may hold for member
 * copies, any whole number or `unlimited` (core's defaults otherwise: 20,000 files and 256 MiB).
 */
function societyRunCopiesLimits(args: readonly string[]): { readonly ok: true; readonly given: boolean; readonly limits?: SocietyMemberCopiesLimits } | { readonly ok: false; readonly message: string } {
  const filesArg = valueAfter(args, "--copies-max-files"), mbArg = valueAfter(args, "--copies-max-mb");
  const files = parseSocietyRunCount(filesArg, true), mb = parseSocietyRunCount(mbArg, true);
  if (Number.isNaN(files)) return { ok: false, message: `--copies-max-files needs a whole number of files of at least 1, or unlimited, not ${JSON.stringify(filesArg)}.` };
  if (Number.isNaN(mb)) return { ok: false, message: `--copies-max-mb needs a whole number of megabytes of at least 1, or unlimited, not ${JSON.stringify(mbArg)}.` };
  const whole = (value: number): number => Math.min(value, Number.MAX_SAFE_INTEGER);
  const limits: SocietyMemberCopiesLimits = { ...(files !== undefined ? { maxFiles: whole(files) } : {}), ...(mb !== undefined ? { maxBytes: whole(mb * 1_048_576) } : {}) };
  return files === undefined && mb === undefined ? { ok: true, given: false } : { ok: true, given: true, limits };
}

/**
 * Where a `--member-copies` run makes its copies: `--copies-dir`, else `.omega/society-copies` in the workspace, else,
 * when the workspace cannot be written (a read-only checkout), `society-copies` in Omega's home. A folder inside the
 * workspace, outside its `.omega`, is refused: the workspace's copies would hold the copies themselves.
 */
async function societyRunCopiesDirectory(workspaceRoot: string, flag: string | undefined, env: NodeJS.ProcessEnv): Promise<{ readonly ok: true; readonly directory?: string } | { readonly ok: false; readonly message: string }> {
  let directory = flag !== undefined ? path.resolve(workspaceRoot, flag) : undefined;
  if (directory === undefined && !(await societyRunWritable(workspaceRoot))) {
    const { omegaHomeDirectory } = await import("./telemetry/config.js");
    directory = path.join(omegaHomeDirectory(env), "society-copies");
  }
  if (directory === undefined) return { ok: true };
  const relative = path.relative(workspaceRoot, directory);
  const inside = relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
  if (inside && relative !== ".omega" && !relative.startsWith(`.omega${path.sep}`)) {
    return { ok: false, message: `the member copies folder must be outside the workspace, or in its .omega folder, so the copies do not copy themselves (got ${JSON.stringify(flag ?? directory)}); pass --copies-dir <path>.` };
  }
  return { ok: true, directory };
}

/** Whether a run can make its copies folder in the workspace: its `.omega`, or the workspace itself, is writable. */
async function societyRunWritable(workspaceRoot: string): Promise<boolean> {
  for (const candidate of [path.join(workspaceRoot, ".omega"), workspaceRoot]) {
    try {
      await access(candidate, fsConstants.W_OK);
      return true;
    } catch (error) {
      if ((error as { readonly code?: unknown }).code !== "ENOENT") return false;
    }
  }
  return false;
}

import { constants as fsConstants } from "node:fs";
import { access, readFile } from "node:fs/promises";
import type { SocietyMemberCopiesLimits } from "./society/member-copies.js";

/** How many times a member ran, merged into the `SocietyRunMember` declared above (declared here so the cited lines keep their numbers). */
export interface SocietyRunMember {
  /** How many times the member's part was tried, when a failure was run again: its row shows the latest outcome. */
  readonly attempts?: number;
}

/**
 * One row per member: a member is its id. A failed member run again in its team is one agent (fold-tree.ts counts its
 * attempts). A member that also works in another team keeps that id, and its row takes the later outcome; when its
 * earlier work failed, the later one is its part run again, so the attempts of both add up.
 */
function addSocietyRunMember(members: SocietyRunMember[], row: SocietyRunMember): void {
  const seen = members.findIndex((member) => member.id === row.id);
  if (seen < 0) {
    members.push(row);
    return;
  }
  const earlier = members[seen]!;
  const attempts = earlier.status === "failed" ? (earlier.attempts ?? 1) + (row.attempts ?? 1) : Math.max(earlier.attempts ?? 1, row.attempts ?? 1);
  members[seen] = { ...row, ...(attempts > 1 ? { attempts } : {}) };
}
/** The undone parts, merged into the types declared above (declared here so the lines above do not move). */
export interface SocietyRunReport {
  /** When the run stopped before it was done: every part of the goal nobody finished, by name, with its reason (and its team). */
  readonly unfinished?: readonly SocietyUnfinishedPart[];
}
interface RouteOutcome {
  readonly unfinished?: readonly SocietyUnfinishedPart[];
}
/** The tree route's answer with the undone parts named under it, as the fixed and elastic turns name theirs. */
function withSocietyRunUnfinished(text: string, unfinished: readonly SocietyUnfinishedPart[] = []): string {
  const note = societyUnfinishedNote(unfinished);
  return note === undefined ? text : `${text}\n\n${note}`;
}
// Imported last (imports are hoisted) so the lines above do not move.
import { societyUnfinishedNote, type SocietyUnfinishedPart } from "./society/unfinished-parts.js";
import { resolvedModelRefusal } from "./model-policy.js";
import type { ChatConfig } from "./chat/config.js";
import { ciEnvironment } from "./cli-headless-exit.js";

/**
 * The saved chat config without a `maxRetries` of 0. That 0 is a choice for the chat, where the user can send a turn
 * again; a member of an unattended run would end at the first 429. `OMEGA_MODEL_RETRY=off` turns the retry of a run off.
 */
function withoutSavedRetryOff(config: ChatConfig): ChatConfig {
  if (config.maxRetries !== 0) return config;
  const { maxRetries: _chatOnly, ...rest } = config;
  return rest;
}
import { signInRuleRefusal } from "./sign-in-policy.js";
import { sayProviderPause } from "./chat/inner-waits.js";
import { countingEverything } from "./society/person-wait.js"; // last, so the lines above keep their numbers

interface RouteLimits {
  /** At a terminal: the rows of the agents, which change in place. */
  readonly screen?: SocietyRunScreen;
}

/** The rows of the agents, where stderr is a terminal that a person looks at; undefined in a pipe, a log and CI, which get the lines they always had. */
async function screenAtTerminal(io: SocietyRunIo, goal: string, route: SocietyRunRoute, set: {
  readonly maxAgents: number | undefined; readonly maxSeconds: number | undefined; readonly limitSeconds: number;
  readonly memberTimeout: number | undefined; readonly tokenBudget: number | undefined; readonly costBudgetUsd: number | undefined;
}): Promise<SocietyRunScreen | undefined> {
  const stream = io.stderr as ScreenStream;
  if (stream.isTTY !== true) return undefined;
  const [{ isLiveTerminal, openRunScreen }, { DEFAULT_MAX_AGENTS }, { DEFAULT_MAX_MEMBERS }] = await Promise.all([
    import("./society-run-screen.js"), import("./society/run-society.js"), import("./society/elastic-turn.js")
  ]);
  if (!isLiveTerminal(stream, io.env)) return undefined;
  const agents = set.maxAgents ?? (route === "elastic" ? DEFAULT_MAX_MEMBERS : DEFAULT_MAX_AGENTS);
  const memberMs = societyRunMemberTimeout(set.memberTimeout, set.maxSeconds).perSubtaskMs ?? UNATTENDED_MEMBER_SECONDS * 1000;
  return openRunScreen(stream, io.env, goal, route, {
    endsAfterMs: set.limitSeconds * 1000,
    ...(Number.isFinite(agents) ? { agents } : {}),
    ...(set.maxSeconds !== undefined ? { ms: set.maxSeconds * 1000 } : {}),
    ...(set.costBudgetUsd !== undefined ? { usd: set.costBudgetUsd } : {}),
    ...(set.tokenBudget !== undefined ? { tokens: set.tokenBudget } : {}),
    ...(memberMs !== undefined && route !== "elastic" ? { memberMs } : {}),
  });
}

/** The report below the rows of the agents: only what they do not say, and the result. */
async function formatSocietyRunBelowRows(report: SocietyRunReport, { columns = 80 }: Partial<NodeJS.WriteStream>, env: NodeJS.ProcessEnv): Promise<string> {
  const lines = formatSocietyRun(report).split("\n");
  const said = /^ {2}(?:Verified|Hint|In flight|Plan) {2,}: /u;
  const result = lines.indexOf("Result:");
  const news = lines.slice(0, result).filter((line) => said.test(line));
  const { answerAtTerminal } = await import("./society-run-answer.js");
  return ["", ...(news.length > 0 ? [...news, ""] : []), answerAtTerminal(lines.slice(result + 1).join("\n"), columns, env.NO_COLOR === undefined || env.NO_COLOR === "")].join("\n");
}

import type { ScreenStream, SocietyRunScreen } from "./society-run-screen.js";
// society/docker-preflight.js: loaded on demand only when a tree run uses Docker.

/** Why the goal was not split, merged into the plan declared above (declared here so the lines above keep their numbers). */
export interface SocietyRunPlan {
  /** On elastic: the planning call timed out or failed, or its reply named no part, so one member worked on the whole goal. */
  readonly failure?: ElasticPlanFailure;
}

interface RouteLimits {
  /** On fixed and tree, when the goal names files: all of them went along with it, or some could not. */
  readonly goalFiles?: "along" | "missing";
}

/** One part of a fixed or tree run that a member finished. */
interface MemberPart {
  readonly nodeId: string;
  readonly memberId: string;
  readonly part: string;
  /** Why what the member returned does not show the part done, as on the elastic route. */
  readonly concern?: string | undefined;
}

/** What a member wrote is an answer all the same when this many characters are left without what it had no access to. */
const ANSWER_CHARS = 60;

/**
 * The members' parts of a fixed or tree run, judged by what each one returned (member-output-check.ts), as the elastic
 * route judges its own: a bare empty result, or a member's word that it could not open what the goal needs. A part that is
 * run again counts as it ended last.
 */
async function memberParts(goal: string, root: string, goalFiles: RouteLimits["goalFiles"]) {
  const { societyGoalNeedsWorkspace, societyMemberOutputConcern } = await import("./society/member-output-check.js");
  const needsWorkspace = societyGoalNeedsWorkspace(goal, root);
  const finished = new Map<string, MemberPart>(), named = new Map<string, string>(), evidence = new Map<string, string>(), acted = new Map<string, number>();
  const keyOf = (nodeId: string, id: string): string => `${nodeId}\u0000${id}`;
  const concernOf = (output: string, toolCalls: number): string | undefined => {
    const concern = societyMemberOutputConcern(output, toolCalls, needsWorkspace);
    // The files of the goal stand in it, so a member can lack access and still do its part.
    if (concern === undefined || goalFiles !== "along" || societyMemberOutputConcern(output, toolCalls) !== undefined) return concern;
    const rest = output.split(/(?<=[.!?])\s+|\n+/u).filter((sentence) => /\b(?:but|however|though|based on|from the)\b/iu.test(sentence) || societyMemberOutputConcern(sentence, 0, true) === undefined);
    return rest.join(" ").trim().length >= ANSWER_CHARS ? undefined : concern;
  };
  return {
    /** Core tells what a member returned at more length here than on the event that follows. */
    afterMemberTask: (task: { readonly nodeId: string; readonly subtaskId: string; readonly evidenceSummary: string }): void => {
      evidence.set(keyOf(task.nodeId, task.subtaskId), task.evidenceSummary);
    },
    watching: (next: ((event: SocietyTreeStreamEvent) => void) | undefined) => (event: SocietyTreeStreamEvent): void => {
      const { memberId, subtaskId, objective, summary, ok } = event.metadata ?? {};
      if (typeof memberId === "string" && typeof subtaskId === "string") {
        const key = keyOf(event.nodeId, subtaskId);
        if (event.kind === "agent.task.delegated") {
          if (typeof objective === "string") named.set(key, objective);
          acted.set(keyOf(event.nodeId, memberId), 0);
          finished.delete(key);
          evidence.delete(key);
        } else if (event.kind === "agent.task.completed" && ok !== false) {
          const short = typeof summary === "string" ? summary : "", long = evidence.get(key) ?? "";
          const output = long.startsWith(short.replace(/\s+/gu, " ").trim()) ? long : short;
          finished.set(key, { nodeId: event.nodeId, memberId, part: named.get(key) ?? subtaskId, concern: concernOf(output, acted.get(keyOf(event.nodeId, memberId)) ?? 0) });
        }
      }
      next?.(event);
    },
    /** `next` with the end of a member that could not do its part told as one that failed. */
    telling: (next: (event: SocietyEvent) => void) => (event: SocietyEvent): void => {
      if (event.kind === "agent.tool" && event.ok && event.executed !== false) {
        const key = keyOf(event.nodeId, event.agentId);
        acted.set(key, (acted.get(key) ?? 0) + 1);
      }
      const concern = event.kind !== "agent.end" || !event.ok ? undefined
        : [...finished.values()].filter((part) => part.nodeId === event.nodeId && part.memberId === event.agentId).at(-1)?.concern;
      next(event.kind === "agent.end" && concern !== undefined ? { ...event, ok: false, summary: couldNotDoItsPart(concern) } : event);
    },
    judged: (ran: RouteOutcome): RouteOutcome => {
      const unable = [...finished.values()].flatMap(({ concern, ...part }) => (concern === undefined ? [] : [{ ...part, concern }]));
      if (unable.length === 0) return ran;
      const tree = unable.reduce((shown, { nodeId, memberId, concern }) => foldSocietyEvent(shown, { kind: "agent.end", nodeId, agentId: memberId, ok: false, summary: couldNotDoItsPart(concern) }), ran.tree);
      const told = { ...ran, tree, unfinished: [...(ran.unfinished ?? []), ...unable.map(({ part, concern }) => ({ part: oneLine(part), reason: concern }))] };
      // A run that stopped keeps its reason, and one whose files nobody could open is about to get a better one.
      if (goalFiles === "missing" || (!ran.deliverable && ran.partsMissing === undefined)) return told;
      if (unable.length === finished.size) {
        const { partsMissing: _nothingDelivered, ...rest } = told;
        const why = `no member could do its part (${unable.length} of ${finished.size}; ${unable[0]!.memberId} ${unable[0]!.concern})`;
        return { ...rest, deliverable: false, stopReason: why, text: `Not done: ${why}. What the team wrote without it:\n\n${ran.text}` };
      }
      const missing = `${unable.length} of ${finished.size} parts were not done by their members, so they are not covered: ${unable.map(({ memberId, part, concern }) => `${memberId} "${cutForDisplay(oneLine(part), 160)}" ${concern}`).join("; ")}`;
      const partsMissing = ran.partsMissing === undefined ? missing : `${ran.partsMissing}; ${missing}`;
      return { ...told, deliverable: false, partsMissing, stopReason: partsMissing, text: `${ran.text}\n\n_Partial result: ${missing}._` };
    },
  };
}

const couldNotDoItsPart = (concern: string): string => `member could not do its part: ${concern}`;
const oneLine = (text: string): string => text.replace(/\s+/gu, " ").trim();

import type { SocietyTreeStreamEvent } from "@omega/core";
import type { ElasticPlanFailure } from "./society/elastic-turn.js";

/** What each member did, and where the run is kept, merged into the types declared above (declared here so the lines above do not move). */
export interface SocietyRunMember extends Partial<SocietyMemberWork> {}
export interface SocietyRunReport {
  /** With `--json`: the run's record in Omega's home, for `omega runs get <id> --run-store <store>`; null when it was not kept. */
  readonly record?: SocietyRunRecordPlace | null;
}
interface RouteLimits {
  /** Reads what each member's model is asked and answers. */
  readonly work: SocietyMemberWorkRecorder;
}

/** Keeps the finished run in Omega's home; null, with a line on `err`, when that fails: the run itself is done. */
async function keepRun(
  io: SocietyRunIo,
  { report, status, startedAt }: { readonly report: SocietyRunReport } & Pick<SocietyRunToKeep, "status" | "startedAt">,
  err: SocietyRunIo["stderr"] = io.stderr,
): Promise<SocietyRunRecordPlace | null> {
  try {
    const { keepSocietyRun, societyRunStorePath } = await import("./society/run-record.js");
    const store = societyRunStorePath(io.env);
    if (store === undefined) return null;
    const { goal, result, ...rest } = report;
    return await keepSocietyRun(store, { goal, result, model: report.model, status, startedAt, report: rest, ...(report.terminatedBy !== null ? { error: report.terminatedBy } : {}) });
  } catch (error) {
    err.write(`society run: this run was not saved: ${cutForDisplay(maskForDisplay(error instanceof Error ? error.message : String(error)).replace(/\s+/gu, " "), 200)}\n`);
    return null;
  }
}

function recordLine(record: SocietyRunRecordPlace | null): string {
  return record === null ? "" : `society run: saved. See each agent's work: omega runs get ${record.id} --run-store ${quotedToCopy(record.store) ?? "STORE"} --json\n`;
}

import { quotedToCopy } from "./copy-line.js";
import type { SocietyMemberWork, SocietyMemberWorkRecorder } from "./society/member-work.js";
import type { SocietyRunRecordPlace, SocietyRunToKeep } from "./society/run-record.js";

export interface SocietyRunReport {
  /** Where the run stops at the latest: `--token-budget` and `--cost-budget-usd`, else a default for its size. Null on a model that costs nothing. */
  readonly spendCap?: SwarmSpendCap | null;
}

import type { SwarmSpendCap } from "./chat/hard-budget.js";
