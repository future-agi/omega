import { AsyncLocalStorage } from "node:async_hooks";
import type { StudioRunControl } from "@omega/studio-protocol";
import type { ChannelRunControlSource } from "../serve/mounts/channel-run-control.js";

/** Who a Slack post is from: the agent's name (Slack's `username`) and, when configured, its picture (`icon_url`). */
export interface SlackAgentIdentity {
  /** 1 to 80 characters. */
  readonly name: string;
  /** An https URL of the picture. */
  readonly iconUrl?: string;
}

/** Slack-only post settings of {@link SlackChannelHandlerConfig}. */
export interface SlackChannelPostConfig {
  /**
   * The agent each post of this entry is from: every `chat.postMessage` carries `username` (and `icon_url`), which needs the
   * `chat:write.customize` scope. When Slack refuses it (`missing_scope`, `not_allowed`, `not_allowed_token_type`) the post goes
   * once more as the bot with the name in bold before the text (`*Planner*: …`), and so do the later posts of this installation.
   * A native stream (`chat.startStream`) takes no username: a streamed reply shows the bot.
   */
  readonly identity?: SlackAgentIdentity;
  /**
   * The agents of a team reply, by the name a reply part carries (`{ type: "text", text, agent }`). A reply whose parts name agents
   * goes as one message per agent, each from that agent; a part's agent without an entry here posts with that name and no picture.
   */
  readonly agents?: Readonly<Record<string, SlackAgentIdentity>>;
  /**
   * While a turn runs without a stream (`streaming: false`), one "Working…" message in the thread names the current step (the node
   * or tool that started last), updated by `chat.update` at most once every 2 seconds, and the answer replaces it. Defaults to false.
   */
  readonly working?: boolean;
}

/** Options of {@link SlackChannelHandlerOptions} for run control. */
export interface SlackChannelControlOptions {
  /**
   * The deployment's stop, emergency stop and resume (Studio's `StudioDeploymentStop`). With a known stop actor, a new message while
   * stopped is admitted, held and answered once "This agent is stopped by …", and the event gets 200; each applied stop posts once in
   * every thread with work, and a resume posts once in each thread that was told and then runs what was held.
   */
  readonly control?: ChannelRunControlSource;
}

/** The run-control fields of {@link SlackChannelRunResult}. */
export interface SlackChannelRunControlResult {
  /** The last control action on the run (who cancelled it): a cancelled run's reply then names them. */
  readonly control?: StudioRunControl;
}

/** Extra fields of a `waitForRun` request. */
export interface SlackChannelWaitSteps {
  /** Called with the name of the step (node or tool) that started last, while the run works. An upstream may ignore it. */
  readonly onStep?: (step: string) => void;
}

const own = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null && Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
const fault = () => new Error("Slack channel operation failed");
const validIdentity = (value: unknown): boolean => {
  const name = own(value, "name"), icon = own(value, "iconUrl");
  if (typeof name !== "string" || name.trim() === "" || [...name].length > 80 || /[\p{C}]/u.test(name)) return false;
  if (icon === undefined) return true;
  try { return typeof icon === "string" && new URL(icon).protocol === "https:"; } catch { return false; }
};
/** Validates the post settings; throws the channel's one fault. */
export function checkSlackPostConfig(config: SlackChannelPostConfig): void {
  const identity = own(config, "identity"), agents = own(config, "agents"), working = own(config, "working");
  if (identity !== undefined && !validIdentity(identity)) throw fault();
  if (agents !== undefined && (typeof agents !== "object" || agents === null || Array.isArray(agents) ||
    Object.keys(agents).length > 32 || Object.values(agents).some(value => !validIdentity(value)))) throw fault();
  if (working !== undefined && typeof working !== "boolean") throw fault();
}

/** The identity the posts of the current async context are from (one agent of a team reply); unset for the entry's own. */
export const slackPostAs = new AsyncLocalStorage<SlackAgentIdentity>();

const IDENTITY_REFUSALS: ReadonlySet<string> = new Set(["missing_scope", "not_allowed", "not_allowed_token_type"]);
/** `*Name*` as Slack mrkdwn bold: the name's own `*`, `&`, `<` and `>` cannot change the markup. */
export const slackBoldName = (name: string): string => `*${name.replace(/\*/g, "").split("&").join("&amp;").split("<").join("&lt;").split(">").join("&gt;")}*`;

/**
 * The Slack transport with per-agent identity: a `chat.postMessage` carries `username` and `icon_url` of the context's agent
 * ({@link slackPostAs}) or the entry's `identity`. A refused identity posts once more as the bot with the name in bold before the
 * text, and the installation's later posts and edits do the same.
 */
export function slackIdentityFetch(config: SlackChannelPostConfig, inner: (input: string | URL | Request, init?: RequestInit) => Promise<Response>) {
  let refused = false;
  const configured = own(config, "identity") as SlackAgentIdentity | undefined;
  const prefixed = (body: Record<string, unknown>, identity: SlackAgentIdentity) =>
    typeof body.text === "string" ? { ...body, text: `${slackBoldName(identity.name)}: ${body.text}` } : body;
  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const identity = slackPostAs.getStore() ?? configured;
    let method: string | undefined;
    try { method = new URL(String(input instanceof Request ? input.url : input)).pathname.split("/").at(-1); } catch { method = undefined; }
    if (identity === undefined || (method !== "chat.postMessage" && method !== "chat.update")) return inner(input, init);
    let body: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(String(init?.body));
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return inner(input, init);
      body = parsed as Record<string, unknown>;
    } catch { return inner(input, init); }
    if (method === "chat.update") return refused ? inner(input, { ...init, body: JSON.stringify(prefixed(body, identity)) }) : inner(input, init);
    if (!refused) {
      const response = await inner(input, { ...init, body: JSON.stringify({ ...body, username: identity.name, ...(identity.iconUrl === undefined ? {} : { icon_url: identity.iconUrl }) }) });
      const error = own(await response.clone().json().catch(() => undefined), "error");
      if (typeof error !== "string" || !IDENTITY_REFUSALS.has(error)) return response;
      refused = true;
      await response.body?.cancel().catch(() => undefined);
    }
    return inner(input, { ...init, body: JSON.stringify(prefixed(body, identity)) });
  };
}

/** One agent's part of a team reply. `agent` is undefined for text no agent is named on. */
export interface SlackAgentPart { readonly agent: string | undefined; readonly text: string }

/**
 * The per-agent parts of a run output: content parts (the output itself or its `content`) that are all text, at least one naming its
 * agent (`{ type: "text", text, agent }`). Consecutive parts of one agent join with a blank line. Undefined for any other output,
 * which goes as one reply.
 */
export function slackAgentParts(output: unknown): SlackAgentPart[] | undefined {
  const list = Array.isArray(output) ? output : Array.isArray(own(output, "content")) ? own(output, "content") as unknown[] : undefined;
  if (list === undefined || list.length === 0 || list.length > 64) return undefined;
  const parts: SlackAgentPart[] = [];
  let named = false;
  for (const part of list) {
    const text = own(part, "text"), agent = own(part, "agent");
    if (own(part, "type") !== "text" || typeof text !== "string") return undefined;
    if (agent !== undefined && (typeof agent !== "string" || agent.trim() === "" || [...agent].length > 80)) return undefined;
    if (text === "") continue;
    if (agent !== undefined) named = true;
    const last = parts.at(-1);
    if (last !== undefined && last.agent === agent) parts[parts.length - 1] = { agent, text: `${last.text}\n\n${text}` };
    else parts.push({ agent: agent as string | undefined, text });
  }
  return named && parts.length > 0 ? parts : undefined;
}
