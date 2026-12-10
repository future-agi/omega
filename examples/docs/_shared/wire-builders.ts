/**
 * Vendor replies in each vendor's own wire format, for replay fixtures and tests.
 *
 * Moved to `@omega/core/testing` (`vendorReply`, `replyExchange`, `vendorEndpoint`), where the URL and
 * the wire format come from `describeModelRoute`, so they are the ones `createProviderFromModel` uses.
 * This file re-exports them for the docs with `azure:` on the docs' Azure resource
 * (`AZURE_DOCS_ENDPOINT` in `models.ts`), so an `azure:my-gpt-4o` replay needs no
 * `AZURE_OPENAI_ENDPOINT` to build its fixture.
 */

import {
  replyExchange as coreReplyExchange,
  vendorEndpoint as coreVendorEndpoint,
  vendorReply as coreVendorReply,
  type ReplayExchange,
  type ReplayExpectation,
  type ReplayResponse,
  type ReplyOptions,
  type VendorEndpoint
} from "@omega/core/testing";
import { AZURE_DOCS_ENDPOINT, AZURE_ENDPOINT_ENV } from "./models.ts";

export type { ReplyOptions, ToolCallReply, Wire } from "@omega/core/testing";

/** The route variables the docs' replays read: `azure:` on the docs' resource, and nothing else. */
const DOCS_ROUTE_ENV: Readonly<Record<string, string>> = Object.freeze({ [AZURE_ENDPOINT_ENV]: AZURE_DOCS_ENDPOINT });

/** Split `"openai:gpt-4o-mini"` into its endpoint URL, wire format and the bare model name. */
export function vendorEndpoint(modelId: string): VendorEndpoint {
  return coreVendorEndpoint(modelId, { env: DOCS_ROUTE_ENV });
}

/** One model turn from the vendor behind `modelId`, as both a JSON body and an event stream. */
export function vendorReply(modelId: string, options: ReplyOptions): ReplayResponse {
  return coreVendorReply(modelId, options, { env: DOCS_ROUTE_ENV });
}

/** A whole replay exchange: the vendor's URL, what the request must show, and the reply. */
export function replyExchange(modelId: string, reply: ReplyOptions, expect?: ReplayExpectation): ReplayExchange {
  return coreReplyExchange(modelId, reply, expect, { env: DOCS_ROUTE_ENV });
}
