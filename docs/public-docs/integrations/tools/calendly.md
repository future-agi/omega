# Calendly
<!-- page: type=integration status=ready evidence=ci-replay vendor=calendly package=@omega/core import=@omega/core applies-to=sdk -->

Give an agent tools that read your Calendly event types, scheduled events and invitees and, after approval, create single-use scheduling links or cancel events. `createCalendlyTools` returns seven tools that call the Calendly REST API with your token.

## When to use

- **A scheduling assistant that answers "what is on my calendar" and sends a booking link:** the [minimal example](#minimal-example) lists the week's events, then asks to create a single-use link.
- **Answers about events and invitees with no way to change them:** set `readOnly` ([Options](#options)).
- **Links an agent may create on its own, with a person deciding on cancellations:** the `approveTool` policy in the [minimal example](#minimal-example) approves scheduling links and refuses cancellations.

## When not to use

- **Letting a person pick a time on your site.** Use [Calendly's embed options](https://help.calendly.com/hc/en-us/articles/223147027-Embed-options-overview); these tools create links and read data.
- **Reacting to a new booking.** Receive Calendly's webhooks with [signed webhooks](../channels/signed-webhooks.md) and start a run from the handler.
- **Calendly endpoints these tools do not cover.** Import Calendly's OpenAPI document with the [OpenAPI tools](openapi.md).

## At a glance

<!-- table: matrix -->
| Capability | Supported | Notes |
| --- | --- | --- |
| Read the current user, event types, scheduled events and invitees | yes | Lists follow Calendly's own next-page link |
| Create a single-use scheduling link | yes | Needs approval |
| Cancel a scheduled event | yes | Needs approval; Calendly emails the invitees |
| Email addresses in results | opt in | Left out unless a call passes `includeEmail: true` |
| Deleting records | no | These tools include no delete call, so `allowDelete` is reserved |
| Redirects | no | A 3xx answer fails with `http_error` |

- **Import:** `createCalendlyTools` from `@omega/core`.
- **Credential:** a personal access token or an OAuth access token, passed as `token` or returned by `getToken`. This module does not fetch or refresh it.
- **Errors:** `CalendlyToolError`, with a `code`, the HTTP `status` and Calendly's machine error code as `vendorCode`.

| Tools | Annotations |
| --- | --- |
| `calendly_get_current_user`, `calendly_list_event_types`, `calendly_list_scheduled_events`, `calendly_get_scheduled_event`, `calendly_list_invitees` | read-only, risk `low` |
| `calendly_create_scheduling_link` | destructive, risk `high` |
| `calendly_cancel_event` | destructive, risk `critical` |

Every tool declares the `calendar` and `personal` data classes and a bearer-token `auth` requirement, so a contract policy can deny it.

## Set up

<!-- steps -->
### Create a token

In Calendly, open **Integrations**, then **API and webhooks**, and create a personal access token. Use an OAuth app instead when the agent acts for many users.

### Pass the token to the tools

Read the token from your secret store or an environment variable such as `CALENDLY_TOKEN`, and pass it as `token`. For a token that rotates, pass `getToken` instead; it is called on every request.
<!-- /steps -->

> [!CAUTION]
> Cancelling an event emails every invitee. An approved cancellation cannot be undone from the agent.

## Minimal example

<!-- include: examples/docs/integrations/tools/calendly.ts#L4-L32 -->
```ts
import { createCalendlyTools, runAgent } from "@omega/core";

export async function main(env: Record<string, string | undefined> = process.env) {
  const token = env.CALENDLY_TOKEN;
  if (!token) throw new Error("Set CALENDLY_TOKEN to a Calendly personal access token.");
  const calendly = createCalendlyTools({ token }); // (1)

  const result = await runAgent(
    {
      name: "Scheduler",
      instructions: "List the events before you create a link. Create a link only when the user asks for one.",
      model: "openai:gpt-4o-mini",
      tools: calendly
    },
    "What is on my calendar between 2026-11-16 and 2026-11-22? Then send me a single-use link for event type 5.",
    {
      approveTool: (request) => {
        const approved = request.toolName === "calendly_create_scheduling_link"; // (2)
        console.log(`approval: ${request.toolName} (${request.risk}) ${approved ? "yes" : "no"}`);
        return { approved, reason: approved ? "a single-use link" : "needs a person" };
      }
    }
  );
  for (const call of result.toolResults) console.log(`${call.name}: ${call.ok ? "ok" : "refused"}`);
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
```

1. The token goes only into the `Authorization` header. It does not appear in a tool result, an error or a trace.
2. The policy approves a scheduling link and refuses every other write, such as `calendly_cancel_event`, which emails the invitees.

The model lists events with no approval, because read tools are read-only and low risk. The link is risk `high`, so the runtime asks `approveTool` first. Without an `approveTool` handler, the runtime refuses every write, and nothing reaches Calendly.

> [!NOTE]
> Tested in CI against fixture responses; CI does not call Calendly.

## Options

<!-- fields -->
| Name | Type | Default | Description |
| --- | --- | --- | --- |
| `token` | `string` | — | A Calendly access token. Pass this or `getToken`. |
| `getToken` | `() => string \| Promise<string>` | — | Returns the token for each request. Pass this or `token`. |
| `readOnly` | `boolean` | `false` | Return only the five read tools. |
| `allowDelete` | `boolean` | `true` | Reserved for tools that delete records; these tools include none. |
| `maxResults` | `number` | `25` | The most records a list call returns, from 1 to 100. |
| `maxPages` | `number` | `10` | The most pages a list call fetches, from 1 to 100. |
| `timeoutMs` | `number` | `30000` | Milliseconds before a request is aborted: an integer from 1 to 2147483647. |
| `fetch` | `CalendlyFetch` | `globalThis.fetch` | The `fetch` each request goes through. |

`token` and `getToken` are the two ways to give the credential; pass exactly one, or `createCalendlyTools` throws a `TypeError`. When `getToken` throws, the call fails with code `credential_unavailable`, and its message is not kept.

Each boolean option accepts only `true` or `false`; a string such as `"false"`, a number or `null` throws a `TypeError`. Options are read as own properties, so an inherited value is ignored.

Resources are named by uuid or by their `https://api.calendly.com/<kind>/<uuid>` URI. A URI on another origin or path is refused before a request.

## Caps

- A list call follows Calendly's own next-page link for at most `maxPages` pages and `maxResults` records, and sets `truncated` when more remained. A link it would follow must be on `https://api.calendly.com` and the same path, or the call fails with `invalid_response`.
- A result holds at most 65,536 bytes of JSON. Whole records are dropped from the end and `truncated` is set.
- A cancellation `reason` is at most 1,000 characters. A returned string is cut at 2,000 characters.
- A scheduling link books one event: Calendly accepts only a `max_event_count` of 1, so `maxEventCount` takes only `1`.

## Errors

An error carries the tool name, the HTTP status and, when the answer holds a short lowercase code, that code. It does not carry Calendly's message, the request or the token. The codes are `invalid_input`, `credential_unavailable`, `unauthorized`, `forbidden`, `not_found`, `rate_limited`, `timeout`, `aborted`, `http_error` and `invalid_response`. Requests are not retried.

## Approval

Both write tools are destructive and not exempt from approval. Without an `approveTool` handler the runtime refuses them, and nothing reaches Calendly. `calendly_cancel_event` is risk `critical` because it notifies invitees.

## Limits

> [!WARNING]
> **Limits.**
> - Results keep a fixed set of fields per object; locations keep only their type.
> - Calendly's error messages are not shown to the model, so it sees `not_found` but not Calendly's explanation.
> - A cancelled event or a created link cannot be undone through these tools.

## Related

<!-- cards -->
- [Tools](../../components/tools.md): how tools, annotations and risk work.
- [Approvals and human review](../../components/approvals-and-hitl.md): the `approveTool` handler and its decisions.
- [OpenAPI tools](openapi.md): tools for any other Calendly endpoint.
<!-- /cards -->
