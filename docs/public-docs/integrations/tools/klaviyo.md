# Klaviyo
<!-- page: type=integration status=ready evidence=ci-replay vendor=klaviyo package=@omega/core import=@omega/core applies-to=sdk -->

Give an agent tools that read your Klaviyo account and, after approval, create or update profiles, subscribe addresses to a list, send a campaign and delete a profile. `createKlaviyoTools` returns nine tools that call the Klaviyo REST API with your private key.

## When to use

- **A marketing agent that signs people up after a check:** the [minimal example](#minimal-example) finds the profile, then asks to subscribe it to a list.
- **Answers about lists, segments, campaigns and metrics with no way to change them:** set `readOnly` ([Options](#options)).
- **Subscriptions an agent may make on its own up to a size limit:** the `approveTool` policy in the [minimal example](#minimal-example) approves small subscriptions and refuses the rest.

## When not to use

- **Collecting consent from a person.** Use a [Klaviyo sign-up form](https://developers.klaviyo.com) or your own consent flow; subscribe only addresses whose owners agreed to receive marketing.
- **Reacting to Klaviyo events, such as a new subscriber.** Receive Klaviyo's webhooks with [signed webhooks](../channels/signed-webhooks.md) and start a run from the handler.
- **Klaviyo endpoints these tools do not cover.** Import Klaviyo's OpenAPI document with the [OpenAPI tools](openapi.md).

## At a glance

<!-- table: matrix -->
| Capability | Supported | Notes |
| --- | --- | --- |
| Find profiles by email, phone number or external id | yes | One filter per call; contact details only with `includeContact` |
| List lists, segments and campaigns | yes | Follows the API's own next link, up to `maxPages` and `maxResults` |
| Read metric aggregates | yes | A POST that changes nothing, so it is a read tool |
| Create or update a profile, subscribe addresses, send a campaign | yes | Each call needs approval |
| Delete a profile | yes | Present unless `allowDelete` is `false`; needs approval |
| Retrying a failed call | no | Nothing is retried |
| Following redirects | no | A 3xx answer is an `http_error` |

- **Import:** `createKlaviyoTools` from `@omega/core`.
- **Key:** a private API key with the scopes the agent needs, passed as `apiKey` or returned by `getApiKey`.
- **Revision:** every request sends the `revision` header `2024-10-15`.
- **Errors:** `KlaviyoToolError`, with a `code`, the HTTP `status` and Klaviyo's error code as `klaviyoCode`.

| Tools | Annotations |
| --- | --- |
| `klaviyo_find_profiles`, `klaviyo_list_lists`, `klaviyo_list_segments`, `klaviyo_list_campaigns`, `klaviyo_get_metric_aggregates` | read-only, risk `low` |
| `klaviyo_upsert_profile`, `klaviyo_subscribe_to_list` | destructive, risk `high` |
| `klaviyo_send_campaign`, `klaviyo_delete_profile` | destructive, risk `critical` |

Every tool declares the `customer-contact` and `marketing` data classes and an API-key `auth` requirement, so a contract policy can deny it.

## Set up

<!-- steps -->
### Create a private API key

In Klaviyo, open **Settings**, then **API keys**, and create a private key with a custom scope. Grant read access to the objects your agent reads, and write access only to the ones it changes, such as subscriptions. This module does not fetch or refresh the key.

### Pass the key to the tools

Read the key from your secret store or an environment variable such as `KLAVIYO_PRIVATE_KEY`, and pass it as `apiKey`. For a key that rotates, pass `getApiKey` instead; it is called on every request.
<!-- /steps -->

> [!CAUTION]
> A campaign send reaches real people, and a profile deletion removes their data. Neither can be undone from the agent.

## Minimal example

<!-- include: examples/docs/integrations/tools/klaviyo.ts#L3-L31 -->
```ts
import { createKlaviyoTools, runAgent } from "@omega/core";

export async function main(env: Record<string, string | undefined> = process.env) {
  const key = env.KLAVIYO_PRIVATE_KEY;
  if (!key) throw new Error("Set KLAVIYO_PRIVATE_KEY to a private API key with the scopes the agent needs.");
  const klaviyo = createKlaviyoTools({ apiKey: key, allowDelete: false }); // (1)

  const result = await runAgent(
    {
      name: "Marketing",
      instructions: "Find the profile first. Subscribe only the address the user names, and only to the list they name.",
      model: "openai:gpt-4o-mini",
      tools: klaviyo
    },
    "Subscribe ada@example.com to the newsletter list L1001. She agreed to marketing email.",
    {
      approveTool: (request) => {
        const emails = request.arguments.emails;
        const approved = request.toolName === "klaviyo_subscribe_to_list"
          && Array.isArray(emails) && emails.length <= 10; // (2)
        console.log(`approval: ${request.toolName} (${request.risk}) ${approved ? "yes" : "no"}`);
        return { approved, reason: approved ? "a small subscription" : "needs a person" };
      }
    }
  );
  for (const call of result.toolResults) console.log(`${call.name}: ${call.ok ? "ok" : "refused"}`);
  console.log(`answer: ${result.content}`);
  return result;
}
```

1. The key goes only into the `Authorization` header. It does not appear in a URL, a tool result, an error or a trace. `allowDelete: false` leaves the delete tool out.
2. The limit is per call, not a running total: an agent can make several approved subscriptions of ten addresses each.

The model finds the profile with no approval, because read tools are read-only and low risk. The subscription is risk `high`, so the runtime asks `approveTool` first. Without an `approveTool` handler, the runtime refuses every write, and nothing reaches Klaviyo.

> [!NOTE]
> Tested in CI against fixture responses; CI does not call Klaviyo.

## Options

<!-- fields -->
| Name | Type | Default | Description |
| --- | --- | --- | --- |
| `apiKey` | `string` | — | A private API key. Pass this or `getApiKey`. |
| `getApiKey` | `() => string \| Promise<string>` | — | Returns the key for each request. Pass this or `apiKey`. |
| `readOnly` | `boolean` | `false` | Return only the five read tools. Only `true` or `false` is accepted. |
| `allowDelete` | `boolean` | `true` | Include `klaviyo_delete_profile`. Only `true` or `false` is accepted. |
| `maxResults` | `number` | `25` | The most records one list call returns, from 1 to 100. |
| `maxPages` | `number` | `10` | The most pages one list call follows, from 1 to 100. |
| `timeoutMs` | `number` | `30000` | Milliseconds before a request is aborted: an integer from 1 to 2147483647. |
| `fetch` | `KlaviyoFetch` | `globalThis.fetch` | The `fetch` each request goes through. |

`apiKey` and `getApiKey` are the two ways to give the key; pass exactly one, or `createKlaviyoTools` throws a `TypeError`. When `getApiKey` rejects, the call fails with code `credential_unavailable`, and its message is not kept, so a secret it names stays out of traces.

A boolean option accepts only `true` or `false`. A string such as `"false"`, the number `0` or `null` throws a `TypeError`, so a misread environment variable cannot turn a safety option on or off by accident.

`readOnly` drops every write and delete tool, so the agent cannot change anything even with an approving handler. `allowDelete: false` drops only the delete tool.

`timeoutMs` bounds each request, including `getApiKey` and reading the answer, and the run's abort signal also stops it. A timed-out call fails with code `timeout`, a cancelled one with `aborted`.

`fetch` is for tests: a test passes a `fetch` that records each request and answers in Klaviyo's response format. Requests go only to `https://a.klaviyo.com/api`.

## Limits

> [!WARNING]
> **Limits.**
> - A list call follows the API's own next link only when it is on `a.klaviyo.com` under `/api/`; any other link fails the call with `invalid_response`.
> - A list result holds whole records only, up to `maxResults` records and 100,000 bytes of JSON. When records were left out, the result has `truncated: true`.
> - Results keep a fixed set of fields per object. A profile shows its email and phone number only when the call passes `includeContact: true`.
> - Free text is capped: an email address at 254 characters, an external id at 255, an id at 64, a profile property key at 64 and its value at 500 characters, at most 50 properties and at most 100 addresses per subscription call.
> - Errors carry the HTTP status and Klaviyo's error code only, not Klaviyo's message, so the model sees `invalid` but not the explanation.
> - Subscribing an address records marketing consent for it. Call the tool only for people who agreed to receive marketing email.
> - A campaign send and a profile deletion cannot be undone through these tools, and the example's `approveTool` limit applies to each call, not to a total.

## Related

<!-- cards -->
- [Tools](../../components/tools.md): how tools, annotations and risk work.
- [Approvals and human review](../../components/approvals-and-hitl.md): the `approveTool` handler and its decisions.
- [OpenAPI tools](openapi.md): tools for any other Klaviyo endpoint.
<!-- /cards -->
