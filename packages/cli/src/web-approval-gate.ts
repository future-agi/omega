/**
 * web-approval-gate — the FOURTH assembly that decides "may this tool call run?" over the operator's
 * own workspace, and the one place that decision is written down for `omega web`.
 *
 * GATE-CMP-019. Round 3 wired `trustAllowsAutoApprovals` through the three assemblies that build the
 * gate with `makeChatApproveTool` (line mode, background lanes, the TUI) and added a structural test
 * that fails the build if a fourth `makeChatApproveTool` call site forgets it. `omega web` is a
 * fourth assembly that the structural test cannot see: it does not call `makeChatApproveTool` at all.
 * It hand-rolled its own handler inside `web-command.ts`, over `sandboxFactory(options.workspace ??
 * process.cwd())` — the SAME directory the trust ceremony decides about — and read no trust posture.
 *
 * Measured on the shipped pin (9d253fe4), in a directory recorded `reduced` through the ceremony's own
 * receipted API, one turn through `POST /api/chat`:
 *   - `shell {command:"chmod 777 probe.txt"}`  → ran. 0o600 → 0o777.
 *   - `file_delete {path:"doomed.txt"}`        → ran. The file is gone.
 *   - `terminal_exec {command:"chmod", args:["777","probe.txt"]}` → refused, but only because the
 *     classifier rates it high: the SAME command line spelled `shell` walked through beside it.
 * The terminal surface confirms a `file_delete` every time and fail-closes when there is nobody to
 * ask; this surface approved one unattended, in a directory the operator had explicitly run reduced.
 *
 * THE RULE HERE, and why it differs from the terminal's.
 * `omega web` has no approval UI: a withheld auto-approval cannot become a prompt, so it becomes a
 * refusal. In an EXPLICITLY reduced directory this gate approves only a read that stays local: the tool
 * declares `readOnly: true` and does not reach the network (`openWorld`, or a `network` permission).
 * A read that reaches the network asks, which here is a refusal, and so is everything else, with a
 * reason that names the decision and where it can still run. "Trusted" and "no decision yet" are unchanged.
 *
 * The refusal is keyed to the tool's own `readOnly` annotation rather than to a list of tool names, for the reason
 * round 3's own repair records: a name list is one spelling of the thing it stops; and that annotation counts only from
 * a source whose hints count (lead ruling 152, `approval-tool-source.ts`). The same discipline fixes the neighbouring
 * hole the measurement above exposed — the risk classification that used to apply to the literal name `terminal_exec`
 * now applies to each of Omega's own command tools (`SHELL_LIKE_TOOL_NAMES`, by built-in identity: lead ruling 128).
 *
 * WHAT THIS GATE CANNOT SEE, said out loud: the runtime only consults an approval handler for a call
 * that is approval-GATED (`approvalRiskThreshold`, an `approval` policy, a `destructive` annotation, or
 * `approvalRequired`). `web-command.ts` passes {@link webReducedTrustApprovalRequirement}, so in a reduced
 * directory every call that reaches the network gets here (`web_search`, `web_fetch`). A tool with no
 * annotations at all is still never gated and no posture here can refuse it; the sandbox denylist +
 * anti-leak (`web-command.ts` `webSandboxFactory`) remain the layer that governs at execution time.
 */
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { builtInToolCallName, classifyHardenedCommandRisk, classifyOmegaCommandRisk, terminalExecArgumentsNeedShell, type OmegaCommandRiskLevel, type SandboxCommandInspection, type ToolApprovalDecision, type ToolApprovalRequest } from "@omega/core";
import { SHELL_LIKE_TOOL_NAMES, SHELL_LINE_ESCALATIONS, extractShellPathCandidates, notOmegasCommandRefusal, outsideAsTheShellReads, outsideWorkspacePathForWorkspace, refuseWithoutShell, terminalCommandEscalation } from "./chat/approval-gate.js";
import { AsyncScope } from "./async-scope.js"; import { safeTuiCommandLine } from "./chat/tui/error-safety.js"; import { bodyObject } from "./web-request.js";
import { askedFirstRefusal } from "./chat/asked-first.js"; import { hasHiddenApprovalText } from "./chat/terminal-text-sanitizer.js"; import { refuseTooManyWords } from "./chat/too-many-words.js";
import { assessWebFetchEgress, webFetchEgressApprovalRequirement } from "./chat/web-fetch-egress-gate.js";
import { REDUCED_TRUST_WAY_OUT, reducedNetworkApprovalRequirement, reducedTrustSessionNotice, unattendedReducedTrustDecision, unattendedReducedTrustRefusal } from "./chat/unattended-trust-gate.js";
import { commandLineFromArgs } from "./chat/utils.js"; import { quotedCommandLineFromArgs } from "./chat/quoted-command-line.js"; import { approvalToolSource, approvalToolSourceLabel, vouchedReadOnly } from "./chat/approval-tool-source.js";

const RISK_RANK: Readonly<Record<OmegaCommandRiskLevel, number>> = { low: 0, moderate: 1, high: 2, critical: 3 };
function maxCommandRisk(a: OmegaCommandRiskLevel, b: OmegaCommandRiskLevel): OmegaCommandRiskLevel {
  return RISK_RANK[a] >= RISK_RANK[b] ? a : b;
}

/** The command risk levels `omega web` runs without asking. Every other level needs a yes at the page, and is refused where nobody can give one. */
const WEB_AUTO_APPROVED_RISKS: readonly OmegaCommandRiskLevel[] = ["low"];

/** What the Safety tab and `GET /api/posture` say about approvals, read from the rules {@link createWebApprovalHandler} applies. */
export function webApprovalPosture(isTrusted: boolean): {
  readonly policy: "fail-closed";
  readonly autoApprove: readonly OmegaCommandRiskLevel[];
  /** The levels that do not run without a yes. */
  readonly denied: readonly OmegaCommandRiskLevel[];
  readonly note: string;
} {
  const autoApprove = isTrusted ? WEB_AUTO_APPROVED_RISKS : [];
  return {
    policy: "fail-closed",
    autoApprove,
    denied: (Object.keys(RISK_RANK) as OmegaCommandRiskLevel[]).filter((level) => !autoApprove.includes(level)),
    note: isTrusted
      ? "This page asks you before a command above low risk, and before a low-risk one that omega chat would ask about. A program that uses the API is refused these: nobody can answer there."
      : "This directory has reduced trust: only tools that read inside the workspace run without a question. This page asks you before a command, a write or a network tool. A program that uses the API is refused these: nobody can answer there."
  };
}

/** A call that waits for the person at the page. */
export interface WebApprovalQuestion {
  readonly id: string;
  readonly toolName: string;
  /** What would run, whole, with secrets masked. */
  readonly call: string;
  /** Why the gate asks, in words for the person. */
  readonly reason: string;
}

export interface WebApprovalQueue {
  /**
   * Runs a turn of the page: what needs a yes in it waits for `owner`, the login that asked. A script's request
   * (`POST /api/chat`) runs outside of one: nobody answers there, so it is refused at once, as it always was.
   */
  within<T>(turn: { readonly owner: object; readonly signal: AbortSignal }, run: () => T): T;
  /** The person's answer. Undefined when nobody can be asked: no page runs this turn, or the page cannot show the call whole. */
  ask(request: ToolApprovalRequest, why: string): Promise<ToolApprovalDecision> | undefined; /** Whether {@link ask} can put this call to somebody. */ canAsk(request: ToolApprovalRequest): boolean;
  /** Answers `GET /api/web-asks` and `POST /api/web-yes` for a login. False: the request is for another route. */
  answer(req: IncomingMessage, url: URL, res: ServerResponse, owner: () => object): boolean;
  /** Ends the questions of a login that was replaced, and puts no other to it: its turn may still run. `owner` is what {@link within} was given for it. */
  closeOwner(owner: object): void;
  /** The server stops: nothing waits any longer. */
  close(): void;
}

/** A longer call is not asked about: the page would have to cut it, and nobody can judge what they do not see. */
const SHOWN_CALL_MAX = 4_000;
const ANSWER_BODY_MAX = 20_000;

/** The whole call in one line, or undefined when the page cannot show all of it. */
function wholeCall(request: ToolApprovalRequest): string | undefined {
  if (hasHiddenApprovalText(request.arguments)) return undefined;
  const { command, args, ...others } = request.arguments;
  const line = commandLineFromArgs(request.arguments, true);
  const rest = line.length > 0 ? others : { command, args, ...others };
  const more = JSON.stringify(rest);
  const text = [line, more === "{}" ? "" : more].filter((part) => part.length > 0).join(" ");
  return text.length > SHOWN_CALL_MAX ? undefined : safeTuiCommandLine(text, SHOWN_CALL_MAX * 2);
}

export function createWebApprovalQueue(): WebApprovalQueue {
  const turns = new AsyncScope<{ readonly owner: object; readonly signal: AbortSignal }>(); const replaced = new WeakSet<object>();
  const pending = new Map<string, { readonly owner: object; readonly question: WebApprovalQuestion; readonly settle: (approved: boolean, reason: string) => void }>();
  const send = (res: ServerResponse, status: number, body: object): void => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(body));
  };
  const decide = (owner: object, body: string): boolean => {
    const { id, approved } = bodyObject(body);
    const waiting = typeof id === "string" ? pending.get(id) : undefined;
    // Another login's question is as unknown as one that was never asked.
    if (waiting === undefined || waiting.owner !== owner) return false;
    if (approved === true) waiting.settle(true, "Approved on the omega web page.");
    else waiting.settle(false, "The person said no to this on the omega web page.");
    return true;
  };
  return {
    within: (turn, run) => turns.run(turn, run), canAsk: (request) => { const turn = turns.getStore(); return turn?.signal.aborted === false && !replaced.has(turn.owner) && wholeCall(request) !== undefined; },
    ask(request, why) {
      const turn = turns.getStore();
      const call = turn === undefined || turn.signal.aborted || replaced.has(turn.owner) ? undefined : wholeCall(request);
      if (turn === undefined || call === undefined) return undefined;
      return new Promise((resolve) => {
        const id = randomUUID();
        const settle = (approved: boolean, reason: string): void => {
          pending.delete(id);
          turn.signal.removeEventListener("abort", onEnd);
          resolve({ approved, reason });
        };
        const onEnd = (): void => settle(false, "The turn ended before the person answered.");
        turn.signal.addEventListener("abort", onEnd, { once: true });
        pending.set(id, { owner: turn.owner, question: { id, toolName: String(request.toolName), call, reason: why }, settle });
      });
    },
    answer(req, url, res, ownerOf) {
      if (req.method === "GET" && url.pathname === "/api/web-asks") {
        const owner = ownerOf();
        send(res, 200, { asks: [...pending.values()].filter((one) => one.owner === owner).map(({ question }) => question) });
        return true;
      }
      if (req.method !== "POST" || url.pathname !== "/api/web-yes") return false;
      const owner = ownerOf();
      let body = "";
      req.on("data", (chunk) => { body += chunk; if (body.length > ANSWER_BODY_MAX) req.destroy(); });
      req.on("end", () => {
        let isAnswered = false;
        try { isAnswered = decide(owner, body); } catch { return send(res, 400, { error: "the body is not a JSON object" }); }
        send(res, isAnswered ? 202 : 404, isAnswered ? { answered: true } : { error: "this question is no longer waiting" });
      });
      return true;
    },
    closeOwner(owner) { replaced.add(owner);
      for (const { owner: questionOwner, settle } of [...pending.values()]) {
        if (questionOwner === owner) settle(false, "The login ended before the person answered.");
      }
    },
    close() {
      for (const { settle } of [...pending.values()]) settle(false, "omega web stopped before the person answered.");
    },
  };
}

export interface WebApprovalGateOptions {
  /**
   * The directory-trust posture of the workspace THIS SERVER serves, read FRESH on every call so a
   * decision recorded mid-session applies to the very next tool call. `true` ONLY for a verified
   * `trusted` decision; a directory the operator ran REDUCED, an undecided one and a log that fails
   * verification are all `false`. Built by `directoryTrustAutoApprovalGate` — the same shared
   * constructor the chat assemblies use.
   */
  readonly trustAllowsAutoApprovals: () => boolean;
  /**
   * The sandbox's own verdict on a shell-like call before it runs (`inspectBeforeApproval` over the
   * web sandbox). A refusal is final, and what the shell-line guard cannot check in advance (`eval`,
   * `$(…)`, an unset variable, a path built at run time) is denied here: this surface cannot ask, and
   * the chat gate would have. Omitted only by tests of the trust rule alone.
   */
  readonly inspect?: (request: ToolApprovalRequest) => Promise<SandboxCommandInspection | undefined>;
  /** Optional environment map for `OMEGA_WEB_FETCH_ALLOWED_DOMAINS` egress checks. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Workspace root served by this web instance, for outside-workspace path/symlink escalation parity with chat. */
  readonly workspaceRoot?: string;
  /** Asks the person at the page what would else be refused because nobody can be asked. */
  readonly approvalQueue?: WebApprovalQueue;
}

/** What a reduced directory refuses, and where the action can still run. */
export function webReducedTrustRefusal(toolName: string): string {
  return unattendedReducedTrustRefusal(toolName, REDUCED_TRUST_WAY_OUT);
}

/**
 * Build the web surface's tool-approval handler.
 *
 * Outside a reduced directory: a command line of Omega's own command tools is risk-classified (low/moderate auto-run;
 * high/critical are refused, because a non-interactive session cannot ask), and Omega's other tools are approved (the
 * web sandbox governs them as they run). A tool that is NOT Omega's own, whatever its name, is refused unless its source
 * counts its hints and it declares `readOnly: true`: see {@link webToolNotOmegasDecision}.
 */
export function createWebApprovalHandler(
  options: WebApprovalGateOptions
): (request: ToolApprovalRequest) => Promise<ToolApprovalDecision> {
  const webApproveTool = async (request: ToolApprovalRequest): Promise<ToolApprovalDecision> => {
    const builtIn = builtInToolCallName(request) ?? ""; // Omega's own tool, by identity, never a name alone
    // A reduced directory withholds this surface's auto-approvals. Local reads are untouched — the same
    // half of the posture the terminal leaves alone — and a read that reaches the network asks, which
    // here is a refusal. Both are recognised by the tool's own declaration, so an unannotated or
    // later-added acting tool is refused without anyone remembering to extend a list. The rule lives in
    // `unattended-trust-gate.ts` because `omega code-worker` is a FIFTH assembly with the same shape.
    const withheld = unattendedReducedTrustDecision({
      request,
      trustAllowsAutoApprovals: options.trustAllowsAutoApprovals(),
      hint: REDUCED_TRUST_WAY_OUT
    });
    if (withheld !== undefined) {
      const reason = withheld.approved ? undefined : askedFirstRefusal(String(request.toolName), { workspaceRoot: options.workspaceRoot ?? process.cwd(), env: options.env ?? process.env }); return reason === undefined ? withheld : { approved: false, reason };
    }
    const command = commandLineFromArgs(request.arguments), notOmegas = builtIn === ""; // a tool that is not Omega's own: never more permissive
    if (!SHELL_LIKE_TOOL_NAMES.has(builtIn) && (!notOmegas || command.length === 0)) {
      if (notOmegas) {
        return webToolNotOmegasDecision(request);
      }
      // file_delete is irreversible and fails closed in non-interactive web.
      if (builtIn === "file_delete") {
        return {
          approved: false,
          reason: `Denied: file_delete requires interactive confirmation (web is non-interactive).`
        };
      }
      // unrestricted web_fetch / web_fetch_many requires host allowlist (OMEGA_WEB_FETCH_ALLOWED_DOMAINS) or interactive approval.
      if (builtIn === "web_fetch" || builtIn === "web_fetch_many") {
        const egress = assessWebFetchEgress(builtIn, request.arguments, {
          ...(options.env !== undefined ? { env: options.env } : {})
        });
        if (egress.requiresApproval) {
          return {
            approved: false,
            reason: `Denied: ${egress.reason ?? `${builtIn} requires interactive approval`} (web is non-interactive).`
          };
        }
      }
      // Omega's own non-destructive file tools: allow (the sandbox anti-leak/denylist governs them at execution time). Never the default for any other tool.
      return { approved: true, reason: "Sandbox-governed web tool." };
    }
    if (command.length === 0) {
      return { approved: true, reason: "Empty command." };
    }
    const tooMany = refuseTooManyWords(request, extractShellPathCandidates); if (tooMany !== undefined) return tooMany; let inspection: SandboxCommandInspection | undefined; try { inspection = await options.inspect?.(request); } catch (error) { return refuseWithoutShell(error); } // a command line a tool that is not Omega's own carries gets Omega's own command tools' checks first
    if (inspection?.refusal !== undefined) {
      return { approved: false, reason: notOmegas ? notOmegasCommandRefusal(request, inspection.refusal) : inspection.refusal, metadata: { posture: "sandbox-policy" } };
    }
    const unresolved = inspection?.unresolved[0];
    const named = inspection?.unresolved.find((entry) => entry.path !== undefined);
    if (named !== undefined) {
      return {
        approved: false,
        reason: `Denied: ${named.path} is protected (${named.detail}); web is non-interactive, so it cannot ask. Run the command in \`omega chat\`, which asks, or in a terminal of your own.`
      };
    }
    if (unresolved !== undefined) {
      return {
        approved: false,
        reason: `Denied: part of this command line can only be checked when the shell runs it (${unresolved.factor}); web is non-interactive, so it cannot ask. Run it in \`omega chat\`, which asks first.`
      };
    }
    // match chat's round-1 hardening — combine core + hardened classifiers,
    // run terminalCommandEscalation (inline interpreters, remote packages, opaque/egress, shell writes,
    // untrusted artifact execution), and auto-run ONLY clean low-risk commands.
    const rawArgs = request.arguments as Record<string, unknown> | undefined;
    const stdin = rawArgs !== undefined && typeof rawArgs["stdin"] === "string" ? rawArgs["stdin"] : undefined;
    const cwd = rawArgs !== undefined && typeof rawArgs["cwd"] === "string" ? rawArgs["cwd"] : undefined;
    const rawCommand = commandLineFromArgs(request.arguments, true);
    if (hasHiddenApprovalText([rawCommand, cwd, stdin])) {
      return {
        approved: false,
        reason: "Denied: command contains hidden control characters and requires interactive approval; web is non-interactive."
      };
    }
    const baseRisk = classifyOmegaCommandRisk(command); // nobody can be asked here, so not `rateAskedLine`
    const hardenedRisk = classifyHardenedCommandRisk({ command, ...(stdin !== undefined ? { stdin } : {}) });
    const argvLine = quotedCommandLineFromArgs(request.arguments);
    const argvRisk = argvLine === undefined ? undefined : classifyHardenedCommandRisk({ command: argvLine, ...(stdin !== undefined ? { stdin } : {}) });
    const level = maxCommandRisk(maxCommandRisk(baseRisk.level, hardenedRisk.level), argvRisk?.level ?? "low");
    const structuredTerminalExec = builtIn === "terminal_exec" && !terminalExecArgumentsNeedShell(request.arguments);
    const escalation = terminalCommandEscalation(command, {
      asksNobody: true,
      ...(structuredTerminalExec ? { escalateFileWrites: true } : SHELL_LINE_ESCALATIONS),
      ...(stdin !== undefined ? { stdin } : {}),
      ...(cwd !== undefined ? { cwd } : {})
    }) ?? ((outsideWorkspacePathForWorkspace(request, options.workspaceRoot) ?? (structuredTerminalExec ? undefined : await outsideAsTheShellReads({ command: "bash", args: ["-c", command], ...(cwd !== undefined ? { cwd } : {}) }, options.workspaceRoot))) !== undefined ? "outside_workspace_path" : undefined);
    if (escalation !== undefined) {
      return {
        approved: false,
        reason: `Denied: command requires interactive approval (${escalation}); web is non-interactive.`
      };
    }
    if (WEB_AUTO_APPROVED_RISKS.includes(level)) {
      return notOmegas ? webToolNotOmegasDecision(request) : { approved: true, reason: `Risk ${level}; auto-approved.` };
    }
    // Moderate/high/critical in a non-interactive web session → fail-closed deny.
    return { approved: false, reason: `Denied: ${level}-risk command requires interactive approval (web is non-interactive).` };
  };
  return async (request) => {
    const denied = await webApproveTool(request), queue = options.approvalQueue;
    if (denied.approved || queue?.canAsk(request) !== true || !/\bnon-interactive\b/u.test(denied.reason ?? "")) return denied; // a final refusal
    const look = await lookBeforeAsking(request, options.inspect); return look.refusal ?? (await queue.ask(request, look.why ?? whyInWords(denied.reason ?? ""))) ?? denied;
  };
}

/**
 * `omega web`'s decision for a call of a tool that is NOT Omega's own. The web sandbox governs only
 * Omega's own tools as they run, and nobody is at the page to ask, so such a call is refused unless its source is one
 * whose hints count (defined in code, or Omega's OpenAPI import) and it declares `readOnly: true`. An MCP, forged,
 * team-written, composite or no-provenance tool's own `readOnly` does not count, so it is always refused here.
 */
export function webToolNotOmegasDecision(request: ToolApprovalRequest): ToolApprovalDecision {
  const name = String(request.toolName);
  const label = approvalToolSourceLabel(approvalToolSource(request));
  if (vouchedReadOnly(request)) {
    return { approved: true, reason: `Read-only ${name}: ${label} that declares itself read-only.` };
  }
  const why = request.annotations?.readOnly === true
    ? `it is ${label}, whose own read-only claim does not count`
    : `it is ${label} that does not declare itself read-only`;
  return { approved: false, reason: `Denied: ${name} is not one of Omega's own tools, and ${why}; web is non-interactive, so it cannot ask.` };
}

/**
 * The web surface's runtime `approvalRequired` posture: in a REDUCED directory, every call to a tool that
 * reaches the network is sent to {@link createWebApprovalHandler}, whatever the tool's own policy says
 * (`web_search` is low risk and `web_fetch` asks nobody by its own policy), and refused there.
 */
export function webReducedTrustApprovalRequirement(
  trustAllowsAutoApprovals: () => boolean,
  env?: Readonly<Record<string, string | undefined>>
): ReturnType<typeof reducedNetworkApprovalRequirement> {
  const reducedNetwork = reducedNetworkApprovalRequirement(trustAllowsAutoApprovals);
  const webFetchEgress = webFetchEgressApprovalRequirement(() => "default", undefined, env);
  return (tool, call) => reducedNetwork(tool, call) ?? webFetchEgress(tool, call);
}

/**
 * The one line `omega web` prints when its server starts over a REDUCED directory: commands and network
 * tools ask on the page, a program that uses the API is refused them, and the command that trusts the directory.
 * "" when trust withholds nothing.
 */
export function webReducedTrustNotice(trustAllowsAutoApprovals: () => boolean, workspaceRoot: string): string {
  return trustAllowsAutoApprovals()
    ? ""
    : reducedTrustSessionNotice({ surface: "omega web", directory: workspaceRoot, outcome: "refuse" });
}

/**
 * The sandbox's own word on a call, right before the person is asked. What it refuses stays refused, whatever words the refusal before
 * it had, and also in a reduced directory, which withholds a call before anybody looks at its command. A protected file that the
 * command names is told to the person.
 */
async function lookBeforeAsking(
  request: ToolApprovalRequest,
  inspect: WebApprovalGateOptions["inspect"],
): Promise<{ readonly refusal?: ToolApprovalDecision; readonly why?: string }> {
  if (commandLineFromArgs(request.arguments).length === 0) return {};
  const tooMany = refuseTooManyWords(request, extractShellPathCandidates);
  if (tooMany !== undefined) return { refusal: tooMany };
  let inspection: SandboxCommandInspection | undefined;
  try {
    inspection = await inspect?.(request);
  } catch (error) {
    return { refusal: refuseWithoutShell(error) };
  }
  if (inspection?.refusal !== undefined) {
    const isOmegas = builtInToolCallName(request) !== undefined;
    const reason = isOmegas ? inspection.refusal : notOmegasCommandRefusal(request, inspection.refusal);
    return { refusal: { approved: false, reason, metadata: { posture: "sandbox-policy" } } };
  }
  const named = inspection?.unresolved.filter((entry) => entry.path !== undefined) ?? [];
  if (named.length === 0) return {};
  return { why: whyInWords(named.map(({ path, detail }) => `${path} is protected: ${detail}`).join("; ")) };
}

/** Why the gate asks, without what it says to a program that cannot be asked. */
function whyInWords(reason: string): string {
  const words = reason
    .replace(/^Denied: /u, "")
    .replace(/[\s;.(]*\b(?:web|this surface|the page) is non-interactive.*$/isu, "")
    .replace(/[\s.]*\bNobody here can answer.*$/su, "");
  return safeTuiCommandLine(words, SHOWN_CALL_MAX);
}
