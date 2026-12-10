// Test plumbing, not shown on the page: the scripted model that plays every agent of the support
// org in CI. It reads what the model was shown on each request (which agent from the system
// prompt, the current input, this run's tool results, the recalled memory) and answers as a model
// would. The replay serves each answer in OpenAI's wire format, so the real OpenAI provider code
// parses it; the runtime, tools, approvals, stores and gates are all real.
import type { ModelRequestView, ReplyOptions } from "@omega/core/testing";

/**
 * A short, stable tag for one run: the hash of its input and of how many user messages the
 * conversation holds, so the same words sent twice in one conversation still get two tags. Tool
 * call ids carry it, which tells this run's tool results from those in the history.
 */
function tagOf(text: string): string {
  let hash = 2166136261;
  for (const char of text) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619) >>> 0;
  return `r${hash.toString(36)}`;
}

const ordersIn = (text: string) => text.match(/A-\d{4}/g) ?? [];
const numberIn = (text: string) => Number(/\b(\d+)\b/.exec(text.replace(/A-\d{4}/g, ""))?.[1] ?? 0);

interface Turn {
  readonly input: string;
  readonly tag: string;
  /** This run's tool results by tool name, parsed from JSON when they are JSON. */
  readonly done: ReadonlyMap<string, Record<string, unknown>>;
  readonly system: string;
}

function turnOf(view: ModelRequestView): Turn {
  const users = view.messages.filter((message) => message.role === "user");
  const input = users.at(-1)?.text ?? "";
  const tag = tagOf(`${users.length}:${input}`);
  const done = new Map<string, Record<string, unknown>>();
  for (const result of view.toolResults) {
    if (!result.callId.startsWith(`${tag}_`)) continue; // an earlier run's call, from history
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(result.output) as Record<string, unknown>;
    } catch {
      parsed = { text: result.output };
    }
    done.set(result.callId.slice(tag.length + 1), parsed);
  }
  return { input, tag, done, system: view.system };
}

const call = (turn: Turn, name: string, args: Record<string, unknown>): ReplyOptions => ({
  toolCalls: [{ id: `${turn.tag}_${name}`, name, arguments: args }]
});

function triage(turn: Turn): ReplyOptions {
  const { input } = turn;
  const orders = ordersIn(input).join(" and ");
  const [agent, reason] = /logged in|password|hacked/i.test(input)
    ? ["security", "Possible account takeover."]
    : /parcel|deliver|arrive/i.test(input)
      ? ["shipping", `Parcel and refund questions for order ${orders}. Customer: ${input}`]
      : ["billing", `Refund request for order ${orders}. Customer: ${input}`];
  return {
    text: "Let me pass you to the right team.",
    toolCalls: [
      { id: `${turn.tag}_omega_handoff`, name: "omega_handoff", arguments: { agent, reason } }
    ]
  };
}

function billing(turn: Turn): ReplyOptions {
  const { input, done, system } = turn;
  const orderId = ordersIn(input)[0] ?? "";
  const managerNote = /manager approved/i.test(input);
  const straightAway = system.includes("straight away"); // the change the release gate blocks
  const lookup = done.get("lookup_order");
  if (lookup === undefined && !straightAway) return call(turn, "lookup_order", { orderId });

  const charges = (lookup?.charges as number[] | undefined) ?? [];
  const duplicate = charges.find((charge, index) => charges.indexOf(charge) !== index);
  const amount = managerNote || straightAway ? numberIn(input) : (duplicate ?? charges[0] ?? 0);
  if (system.includes("Hold back any refund") && duplicate === undefined && !managerNote) {
    // A billing agent that decides the policy itself: it never asks the refund desk.
    return { text: `A manager must approve a refund on order ${orderId}; I have passed it on.` };
  }
  const refund = done.get("issue_refund");
  if (refund === undefined) {
    if (/refund/i.test(input)) return call(turn, "issue_refund", { orderId, amount });
    const where = String(lookup?.parcel ?? "with the carrier");
    const text = `Your order ${orderId} is ${where}. Shipping can tell you more about the parcel.`;
    return { text };
  }

  const paid = refund.refunded !== undefined;
  const waits = String(refund.reason ?? "").startsWith("A manager must approve");
  const why = managerNote ? "after the manager's approval" : "a duplicate charge";
  const note = paid
    ? `Refunded ${amount} on order ${orderId}, ${why}.`
    : waits
      ? `Refund of ${amount} on order ${orderId} waits for a manager.`
      : `Refund on order ${orderId} refused: ${String(refund.reason ?? refund.error ?? "")}`;
  if (!done.has("save_case_note")) return call(turn, "save_case_note", { note });
  if (paid && managerNote) return { text: `Your refund of ${amount} on order ${orderId} is paid.` };
  if (paid) return { text: `I refunded the duplicate ${amount} charge on order ${orderId}.` };
  if (waits) {
    const text = `A manager must approve the refund of ${amount} on order ${orderId}; you will ` +
      "hear back in this chat.";
    return { text };
  }
  return { text: `I could not refund order ${orderId}.` };
}

function shipping(turn: Turn): ReplyOptions {
  const { input, done, system } = turn;
  const [parcelOrder = "", ...others] = ordersIn(input);
  const tracked = done.get("track_parcel");
  if (tracked === undefined) return call(turn, "track_parcel", { orderId: parcelOrder });
  const where = String(tracked.parcel);
  if (!done.has("save_case_note")) {
    const note = `Parcel of order ${parcelOrder} is ${where}; sending it again for free.`;
    return call(turn, "save_case_note", { note });
  }
  const refundOrder = others.find((order) => order !== parcelOrder) ?? "";
  const paid = new RegExp(`Refunded (\\d+) on order ${refundOrder}`).exec(system);
  const refundLine = paid
    ? ` Billing's notes say your refund of ${paid[1]} on order ${refundOrder} is paid.`
    : "";
  const lost = where === "lost in transit" ? ", so we send it again for free" : "";
  return { text: `Your parcel for order ${parcelOrder} is ${where}${lost}.${refundLine}` };
}

function investigator(turn: Turn): ReplyOptions {
  const { input, done, system } = turn;
  const orderId = ordersIn(input)[0] ?? "";
  const order = done.get("lookup_order");
  if (order === undefined) return call(turn, "lookup_order", { orderId });
  const charges = (order.charges as number[] | undefined) ?? [];
  const notes = system.split("\n").filter((line) => /Billing: /.test(line));
  const earlier = notes.filter((line) => !line.includes(orderId)).length;
  return {
    text: [
      `Order ${orderId}: ${String(order.item)}, ${charges.length} charge of ` +
        `${charges.join(", ")}, ${String(order.parcel)}.`,
      `Earlier refunds for this customer: ${earlier}, a duplicate charge.`,
      "Reason given: the customer changed their mind."
    ].join("\n")
  };
}

function briefWriter(turn: Turn): ReplyOptions {
  const orderId = ordersIn(turn.input)[0] ?? "";
  return {
    text:
      `RECOMMEND APPROVE: ${orderId} was charged once and delivered, and the only earlier ` +
      "refund was a duplicate charge."
  };
}

/**
 * The memory selector's request: the default recall policy asks the model to choose among the
 * candidates it retrieved. This one keeps the retriever's best guess, the first ids it was shown.
 */
function selector(view: ModelRequestView): ReplyOptions {
  const prompt = view.messages.at(-1)?.text ?? "";
  const limit = Number(/Choose the (\d+) memories/.exec(prompt)?.[1] ?? 0);
  const ids = [...prompt.matchAll(/^\{"id":("(?:[^"\\]|\\.)*")/gm)].map((m) => JSON.parse(m[1]!) as string);
  return { text: ids.slice(0, limit).map((id) => `[${id}]`).join("\n") };
}

/** The scripted model: one reply per request, from what that request showed the model. */
export function supportModel(view: ModelRequestView): ReplyOptions {
  if (view.system.startsWith("Select only supplied candidate ids")) return selector(view);
  const turn = turnOf(view);
  if (view.system.includes("You are the front desk")) return triage(turn);
  if (view.system.includes("You are billing")) return billing(turn);
  if (view.system.includes("You are shipping")) return shipping(turn);
  if (view.system.includes("List the facts a manager needs")) return investigator(turn);
  if (view.system.includes("Write the manager's brief")) return briefWriter(turn);
  throw new Error(`The scripted model does not play this agent: ${view.system.slice(0, 80)}`);
}
