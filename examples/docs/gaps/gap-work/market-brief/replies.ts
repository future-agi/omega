// The recorded model turns and source pages of the market brief. A scripted model plays the
// analyst (one reply per company, served in the vendor's wire format); Delta's call is refused by
// the vendor, and Ember's source page cannot be fetched. Everything else is the real runtime.
import { type ErrorReply, lastUserText, type ModelRequestView, type ReplyOptions } from "@omega/core/testing";

export const MODEL = "openai:gpt-4o-mini";

const REVENUE: Record<string, number> = { Acme: 12, Bolt: 30, Cobalt: 7, Ember: 19 };

/** The page each source URL serves. Ember's is missing, so its capture fails. */
export const PAGES: Record<string, string> = {
  "https://acme.example/ir": "<h1>Acme investor relations</h1><p>2025 revenue: $12M</p>",
  "https://bolt.example/ir": "<h1>Bolt annual report</h1><p>Revenue for 2025 was $30M</p>",
  "https://cobalt.example/ir": "<h1>Cobalt results</h1><p>FY2025 revenue $7M</p>"
};

export async function capture(url: string): Promise<string> {
  const page = PAGES[url];
  if (page === undefined) throw new Error(`${url} answered 404`);
  return page;
}

/** One analyst reply per company; the vendor refuses the call for Delta. */
export function responder() {
  return (view: ModelRequestView): ReplyOptions | ErrorReply => {
    const company = /Item: (\w+)$/.exec(lastUserText(view))?.[1] ?? "";
    if (company === "Delta") return { status: 400, message: "request refused by the vendor" };
    const revenueMusd = REVENUE[company];
    if (revenueMusd === undefined) throw new Error(`no recorded turn for: ${company}`);
    const source = `https://${company.toLowerCase()}.example/ir`;
    return { text: JSON.stringify({ company, revenueMusd, source }) };
  };
}
