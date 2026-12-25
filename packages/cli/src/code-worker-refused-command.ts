import {
  createOmegaWorkerCommandApproval,
  formatOmegaShellArgv,
  type OmegaWorkerCommandApproval,
  type OmegaWorkerCommandApprovalPolicy,
  type OmegaWorkerCommandApproverContext,
  type RunOutput,
} from "@omega/core";
import { regExpExec } from "./own-fields.js";

const NOBODY =
  "Nobody can approve a command in `omega code-worker chat`. To let it run, start again with";
const PROFILE = '`--profile` and a worker profile made with `autoApproveMaxRisk: "high"`';
/** The end of a refusal that names the profile. */
const WITH_PROFILE = `. ${NOBODY} ${PROFILE}.`;

/**
 * What still writes a long text where the line that holds it is too long for the command check. In parts: Bash puts a
 * here-document over 65,536 bytes into a temporary file, and a user without a runtime directory has no place for one.
 */
const LONG_TEXT =
  ". To write a long text, such as JSON or source code, to a file, use one here-document in place of quotes: `cat > FILE <<'EOF'`. Only a text of more than 20,000 characters needs parts: split it at line ends and add each further part with `cat >> FILE <<'EOF'`, as a command of its own.";

/** Whether a command that needs an approval under this policy runs under the same policy with the risk limit `high`. */
export function runsWithHighRiskLimit(
  policy: OmegaWorkerCommandApprovalPolicy,
  approval: Pick<OmegaWorkerCommandApproval, "riskLevel">,
  context: OmegaWorkerCommandApproverContext,
): boolean {
  if (approval.riskLevel === "critical" || context.program !== undefined) return false;
  const high = { ...policy, autoApproveMaxRisk: "high" } as const;
  return (
    createOmegaWorkerCommandApproval({ command: context.command, policy: high }).decision ===
    "allowed"
  );
}

/** For the person who started `omega code-worker chat`: how a command that its command check stopped can run. */
export function codeWorkerCommandWaysOut(withHighRiskLimit: boolean): string {
  return `${NOBODY} ${withHighRiskLimit ? `${PROFILE}, or with ` : ""}\`--no-command-approval\` (then no command rule applies).`;
}

/**
 * The code worker's `commandApprover`: no. Without one, the sandbox would put a `requires_approval` command to the
 * run's `approveTool`, which a worker profile's `auto-approve` governance answers yes; the worker has no way to ask a
 * person, and it attests its `requireApprovalFor` patterns as refusals (`codeWorkerSandboxRestrictions`).
 *
 * The model reads the refusal. It names a profile with a higher limit where the command runs with one, and else has the
 * words of the sandbox alone: that `--no-command-approval` turns every rule off is for the person, not for the model.
 * A line too long for the check runs with no profile; there it names the form that writes a long text.
 */
export function codeWorkerCommandApprover(policy: OmegaWorkerCommandApprovalPolicy) {
  return (
    approval: OmegaWorkerCommandApproval,
    context: OmegaWorkerCommandApproverContext,
  ): boolean => {
    const wayOut = approval.riskFactors?.includes("too_large_to_grade")
      ? LONG_TEXT
      : runsWithHighRiskLimit(policy, approval, context)
        ? WITH_PROFILE
        : undefined;
    if (wayOut === undefined) return false;
    throw new Error(
      `Sandbox command-approval requires_approval, not approved (risk ${approval.riskLevel}): ${context.command} — ${approval.reasons.join("; ")}${wayOut}`,
    );
  };
}

/**
 * What the command check wrote behind the command in a refusal. The command stands there as one word of a shell line, so
 * its end is known, and nothing of it is read for the words of the check. Undefined where it does not stand there whole.
 */
function wordsBehind(command: unknown, refusal: string): string | undefined {
  if (typeof command !== "string") return undefined;
  const shown = `${formatOmegaShellArgv([command])} — `;
  const at = refusal.indexOf(shown);
  return at < 0 ? undefined : refusal.slice(at + shown.length);
}

/**
 * The reasons of the command check in its own words: the first one, what follows it, and the first word of the rule it
 * names. The line for the person is made of these alone, because a command can hold a password anywhere. A later part
 * can repeat the command as a rule to add, in JSON, so a quote of the command is not a `"` here.
 */
const REASON =
  /^(matched (?:deny|require-approval|allow) rule|risk (?:low|moderate|high|critical) exceeds auto-approve max (?:low|moderate|high|critical)|no allow rule matched|no deny\/approval\/allow constraint|the command is too large or too deeply chained to grade|the command is nested too deeply, or has a part whose end is not certain|the line ends inside a quote or a part|a script in the line could not be read to its end)(?:; default \w+)?(; (?:the line writes to a file|the line opens a network connection with a redirect|an allow rule covers a program only under the name it is written with))?(?:(?:, which an allow rule such as|: add the rules?)? "([\w.-]{1,40})[ "])?/u;
/** The last words of the check. Text of the command cannot stand there. */
const RISK_FACTORS = /; risk factors: [\w, ]+$/u;

/**
 * The line for the person who started the run about the commands that its command check refused: why the first one was,
 * and how many more; undefined when it refused none. The answer of the worker does not have to say it, and the run ends
 * with exit code 0. `--json` and the trace hold the commands.
 */
export function refusedCommandsLine(
  output: Pick<RunOutput, "messages" | "toolResults">,
): string | undefined {
  const typed = new Map<string, unknown>();
  for (const { toolCalls = [] } of output.messages)
    for (const call of toolCalls) typed.set(call.id, call.arguments["cmd"]);
  const refused = new Map<
    unknown,
    { readonly said: string; readonly withHighRiskLimit: boolean }
  >();
  for (const { id, error = "" } of output.toolResults) {
    // Every refusal of the sandbox's command check starts so.
    if (!error.startsWith("Sandbox command-approval ")) continue;
    const withHighRiskLimit = error.endsWith(WITH_PROFILE);
    const command = typed.get(id);
    const refusal = withHighRiskLimit ? error.slice(0, -WITH_PROFILE.length) : error;
    const check = wordsBehind(command, refusal) ?? "";
    const [, why = "the command check did not allow it", more = "", program] =
      regExpExec(REASON, check) ?? [];
    const factors = regExpExec(RISK_FACTORS, check)?.[0] ?? "";
    refused.set(command ?? error, {
      said: `${program === undefined ? "a command" : `${program} …`} (${why}${more}${factors})`,
      withHighRiskLimit,
    });
  }
  const [first] = refused.values();
  if (first === undefined) return undefined;
  const more = refused.size - 1;
  const others = more === 0 ? "" : ` and ${more} more command${more === 1 ? "" : "s"}`;
  const waysOut = codeWorkerCommandWaysOut(
    [...refused.values()].every(({ withHighRiskLimit }) => withHighRiskLimit),
  );
  return `Refused: ${first.said}${others}. ${waysOut}`;
}
