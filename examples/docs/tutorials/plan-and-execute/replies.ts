// The scripted model turns the "Plan, execute and check" steps run against in CI: no key, no
// network. The tree solves sections at the same time, so each request is answered from what the
// model was shown on it (its system prompt, its last user message and its tool results), not from
// its position. The real OpenAI provider parses every reply.
//
// The story: the writer leaves #412 out of its first draft of the whole release. Told so, it either
// fixes it (step 3) or drops #420 instead (step 4), and step 4 splits the release into two sections
// that each pass. The writer always describes #418 wrongly ("sent twice as fast"), which no id check
// can see, until the skeptic of step 5 names the flaw.
import { lastUserText, type ModelRequestView, type ReplyOptions, type Responder } from "@future-agi/omega-core/testing";
import { WRITER } from "./01-fixed-plan.ts";
import { PLAN } from "./04-split-the-work.ts";

export const LINES: Readonly<Record<string, string>> = {
  "#401": "- #401 Export any report as a CSV file.",
  "#405": "- #405 The dashboard has a dark mode.",
  "#412": "- #412 Uploads over 2 GB no longer fail.",
  "#418": "- #418 Webhooks are sent twice as fast.",
  "#420": "- #420 The date picker starts the week on your first day."
};
export const RIGHT_418 = "- #418 A webhook that times out is sent again.";
export const FLAW_418 = "#418 retries a webhook that timed out; it does not make webhooks faster.";

const notes = (...ids: string[]) => ids.map((id) => LINES[id]!).join("\n");
export const MISSING_412 = notes("#401", "#405", "#418", "#420");
export const MISSING_420 = notes("#401", "#405", "#412", "#418");
export const ALL_FIVE = notes("#401", "#405", "#412", "#418", "#420");
export const FEATURES = notes("#401", "#405");
export const FIXES_DRAFT = notes("#412", "#418", "#420");
export const FIXES_REPAIRED = FIXES_DRAFT.replace(LINES["#418"]!, RIGHT_418);

export const TEAM_PLAN =
  "1) Read #401, #405, #412, #418 and #420 with list_changes. 2) Write one line per change.";
export const SECTIONS = ["Features in v2.4: #401, #405", "Fixes in v2.4: #412, #418, #420"];

export interface Script {
  /** The writer's second draft of the whole release, after "#412 is missing". */
  readonly retry?: string;
  /** The sub-steps the planning model writes when the tree splits the release. */
  readonly plan?: readonly string[];
  /** The skeptic hands back its prompt instead of a verdict, as a stub or misrouted model does. */
  readonly echoSkeptic?: boolean;
}

function writer(view: ModelRequestView, user: string, script: Script): ReplyOptions | undefined {
  if (view.toolResults.length === 0) {
    return { toolCalls: [{ id: "call_list", name: "list_changes", arguments: {} }] };
  }
  if (view.messages.some((message) => message.text.includes("[ADVERSARIAL-VERIFY]"))) {
    return { text: FIXES_REPAIRED };
  }
  if (user === TEAM_PLAN) return { text: MISSING_412 };
  if (user.startsWith("Release notes for v2.4")) {
    return { text: user.includes("#412 is missing") ? script.retry ?? ALL_FIVE : MISSING_412 };
  }
  if (/^(Features|Fixes) in v2\.4:/.test(user)) return { text: notes(...(user.match(/#\d+/g) ?? [])) };
  return undefined;
}

function checker(view: ModelRequestView, user: string): ReplyOptions {
  if (view.toolResults.length === 0) {
    return { toolCalls: [{ id: "call_check", name: "check_notes", arguments: { notes: user } }] };
  }
  const { ok, problems } = JSON.parse(view.toolResults[0]!.output) as { ok: boolean; problems: string[] };
  return { text: ok ? "VERIFIED" : `REJECTED: ${problems.join("; ")}` };
}

function skeptic(user: string, script: Script): ReplyOptions {
  if (script.echoSkeptic === true) return { text: user };
  return user.includes(`CLAIMED SOLUTION:\n${FIXES_DRAFT}`)
    ? { text: `VERDICT: WRONG\nFLAW: ${FLAW_418}` }
    : { text: "VERDICT: CORRECT" };
}

/** Answers every model request of the tutorial's steps. Throws on a request it does not expect. */
export function replies(script: Script = {}): Responder {
  return (view) => {
    const user = lastUserText(view);
    const reply = user.startsWith(PLAN)
      ? { text: JSON.stringify((script.plan ?? SECTIONS).map((goal) => ({ goal }))) }
      : view.system.startsWith("Plan the release notes")
        ? { text: TEAM_PLAN }
        : view.system.startsWith("Check the notes")
          ? checker(view, user)
          : view.system.startsWith("Find the flaw")
            ? skeptic(user, script)
            : view.system.startsWith(WRITER)
              ? writer(view, user, script)
              : undefined;
    if (reply === undefined) {
      throw new Error(`unexpected request: system=${JSON.stringify(view.system)} user=${JSON.stringify(user)}`);
    }
    return reply;
  };
}
