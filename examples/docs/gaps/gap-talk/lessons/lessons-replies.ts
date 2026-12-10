// The recorded model turns of the lessons example, served by content (routed replay): each member's
// reply depends on its team, its role and whether a lesson or a ledger entry reached its input.
import { lastUserText, type ModelRequestView, type ReplyOptions } from "@omega/core/testing";

export const MODEL = "openai:gpt-4o-mini";

export const LESSON = "the tax API rejects lowercase country codes; send ISO codes in upper case";

export function responder() {
  return (view: ModelRequestView): ReplyOptions => {
    const input = lastUserText(view);
    const informed = input.includes("rejects lowercase country codes");
    const role = /^You are the (\w+) on the (\w+) team/.exec(view.system);
    if (role === null) throw new Error(`no recorded turn for: ${view.system.slice(0, 80)}`);
    const [, member, team] = role;
    if (team === "payments" && member === "analyst") {
      return { text: `POST /v2/tax with country "us" returned 422.\nLESSON: ${LESSON}` };
    }
    if (team === "payments") {
      return { text: "Invoices call /v2/tax with upper-case ISO codes; tests pass." };
    }
    if (team === "search" && member === "analyst") {
      return { text: "Price display calls the tax API from 3 endpoints." };
    }
    if (team === "search") {
      return {
        text: informed
          ? "Price display sends upper-case ISO codes, as the payments team found."
          : "Price display calls /v2/tax."
      };
    }
    return {
      text: informed
        ? "Both teams send upper-case ISO codes; checkout can switch to /v2/tax."
        : "Checkout can switch to /v2/tax."
    };
  };
}
