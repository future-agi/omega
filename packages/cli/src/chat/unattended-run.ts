/**
 * What changes when nobody is at the chat: how long a command may run by default, and whether web tools are offered.
 */
import type { JsonValue, SandboxNetworkPolicy, ToolDefinition } from "@omega/core";
import { ownField } from "../own-fields.js";
import { resolveChatSandboxNetworkPolicy } from "./sandbox-policy.js";

/** A person is waiting: a command without its own `timeoutMs` stops after a minute. */
export const ATTENDED_COMMAND_TIMEOUT_MS = 60_000;
/** Nobody is waiting: builds and test suites get five minutes before they are stopped. */
export const UNATTENDED_COMMAND_TIMEOUT_MS = 300_000;

/** `--json`, a one-shot message or output that is not a terminal. `--no-tui` with a person typing is attended. */
export function chatRunsUnattended(run: {
  readonly json: boolean;
  readonly isTty: boolean;
  readonly oneShot: boolean;
}): boolean {
  return run.json || run.oneShot || !run.isTty;
}

/** The limit of a command that names none. A call's own `timeoutMs` and every configured ceiling still apply. */
export function defaultChatCommandTimeoutMs(unattended: boolean): 60_000 | 300_000 {
  return unattended ? UNATTENDED_COMMAND_TIMEOUT_MS : ATTENDED_COMMAND_TIMEOUT_MS;
}

const ON_VALUES: readonly string[] = ["1", "true", "yes", "on"];
const WEB_TOOLS: ReadonlySet<string> = new Set([
  "web_search",
  "web_fetch",
  "web_fetch_many",
  "fetch_url",
  "video_transcript",
]);

/**
 * True when web tools are not to be offered: `OMEGA_OFFLINE=1`, or an unattended run whose sandbox network is "none". Both
 * hold whatever transport the host passes: its own `fetch` does not open a network the operator closed.
 */
export function chatWebToolsUnreachable(input: {
  readonly env: NodeJS.ProcessEnv;
  readonly unattended: boolean;
  readonly network: SandboxNetworkPolicy | undefined;
}): boolean {
  if (ON_VALUES.includes((input.env.OMEGA_OFFLINE ?? "").trim().toLowerCase())) return true;
  return input.unattended && resolveChatSandboxNetworkPolicy(input.env, input.network) === "none";
}

export function withoutUnreachableWebTools(
  tools: readonly ToolDefinition[],
  unreachable: boolean,
): ToolDefinition[] {
  return unreachable ? tools.filter((tool) => !WEB_TOOLS.has(tool.name)) : [...tools];
}

const NO_ROUTE = "ENETUNREACH";
/** Other ways a request ends without an answer. A name that does not resolve may be a typing mistake, so it is not here. */
const NO_ANSWER: readonly string[] = [
  "HTML HTTP error",
  "fetch failed",
  "EHOSTUNREACH",
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "disconnected before secure TLS",
];

/** Whether `text` says that there is no route to an IPv4 address (`connect ENETUNREACH 192.0.2.1:443`). */
function noIpv4Route(text: string): boolean {
  return text
    .split(NO_ROUTE)
    .slice(1)
    .some((after) => {
      const address = after.trimStart().split(/[\s,]/u, 1)[0] ?? "";
      return address.split(".").length === 4 && address.split(":").length <= 2;
    });
}

/** Whether an error text carries the status of an answer (`HTTP 403`), which only a server that was reached can give. */
function namesHttpStatus(text: string): boolean {
  return text
    .split("HTTP ")
    .slice(1)
    .some((after) => after[0] !== undefined && after[0] >= "1" && after[0] <= "5");
}

function errorText(error: unknown, depth = 0): string {
  if (!(error instanceof Error) || depth > 4) return "";
  const inner = error instanceof AggregateError ? error.errors.slice(0, 8) : [];
  return [error.message, ...[...inner, error.cause].map((e) => errorText(e, depth + 1))].join(" ");
}

/**
 * What the web tools of one unattended run have found out about the network. When it has no way out they are withdrawn for
 * the rest of the run, so the model does not spend calls on them. "No way out" is `ENETUNREACH` for an IPv4 address, or
 * for an IPv6 one together with another request that got no answer: a container with working IPv4 and no IPv6 gives
 * the second code too. One answer from anywhere, a refusal included, proves a network and keeps the tools.
 */
export class WebReach {
  private answered = false;
  private noRoute = false;
  private noIpv4 = false;
  private unanswered = false;

  get down(): boolean {
    return !this.answered && (this.noIpv4 || (this.noRoute && this.unanswered));
  }

  private failed(text: string): void {
    if (namesHttpStatus(text)) this.answered = true;
    if (text.includes(NO_ROUTE)) this.noRoute = true;
    if (noIpv4Route(text)) this.noIpv4 = true;
    // The tool's own "web_fetch failed" is not the "fetch failed" of the request.
    const reason = text.replaceAll("web_fetch failed", "").replaceAll("web_fetch_many failed", "");
    if (NO_ANSWER.some((mark) => reason.includes(mark))) this.unanswered = true;
  }

  private note(result: JsonValue): void {
    if (result === null || typeof result !== "object") return;
    if (Array.isArray(result)) {
      for (const item of result) this.note(item);
      return;
    }
    const parts = ownField(result, "results");
    const error = ownField(result, "error");
    if (typeof error === "string") this.failed(error);
    else if (Array.isArray(parts) && ownField(result, "backend") === undefined) this.note(parts);
    else if (ownField(result, "ok") !== false) this.answered = true;
  }

  /** `tool`, watched when it is a web tool: it notes how each request ends and is not offered once {@link down} is true. */
  watch(tool: ToolDefinition): ToolDefinition {
    if (!WEB_TOOLS.has(tool.name)) return tool;
    const available = ownField(tool, "isAvailable");
    return {
      ...tool,
      isAvailable: (context) => !this.down && (available === undefined || available(context)),
      execute: async (input, context) => {
        try {
          const result = await tool.execute(input, context);
          this.note(result);
          return result;
        } catch (error) {
          this.failed(errorText(error));
          throw error;
        }
      },
    };
  }
}
