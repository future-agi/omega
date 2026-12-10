# Tool sources
<!-- page: type=landing status=ready -->

Where an agent's tools come from besides `tool()`: MCP servers, OpenAPI documents, the built-in toolkit, web search, browsers, desktops, skills, coding agents and sandboxes. Every source except skills yields standard tools under the approval gate; skills add instructions.

<!-- cards cols=2 -->
- [MCP servers](mcp.md): stdio or Streamable HTTP MCP tools (untrusted by default).
- [Serve tools over MCP](mcp-server.md): expose tools or agents over MCP (approval-gated tools withheld).
- [OpenAPI tools](openapi.md): HTTP API operations with auth, retries and pagination.
- [The built-in toolkit](built-in-toolkit.md): sandboxed file, shell, search and fetch tools.
- [Skills](skills.md): verified `SKILL.md` or code instruction packs.
- [Coda](coda.md): docs, tables and rows (approval for writes).
- [Microsoft 365](microsoft-365.md): Outlook, calendar, OneDrive and Teams.
- [PostHog](posthog.md): HogQL, insights, flags and persons (approval for writes).
- [Mixpanel](mixpanel.md): segmentation, funnels and profiles (approval for writes).
- [QuickBooks Online](quickbooks.md): customers, invoices and accounts (approval for writes).
- [DocuSign](docusign.md): envelopes, recipients and templates (approval for sends/voids).
- [Webflow](webflow.md): sites, CMS collections and items (approval for publish/delete).
- [Bitbucket](bitbucket.md): repos, PRs, issues and files (approval for writes).
- [Mailchimp](mailchimp.md): audiences, members and campaigns (approval for writes).
- [Trello](trello.md): boards, lists and cards (approval for changes).
- [Todoist](todoist.md): projects, tasks and comments (approval for writes).
- [GitHub](github.md): issues and pull requests.
- [Notion](notion.md): pages.
- [Web search](web-search.md): default `web_search` tool and providers.
- [WordPress](wordpress.md): posts, pages and categories (approval for writes).
- [Read web pages](read-web-pages.md#read-web-pages): `web_fetch` and `web_fetch_many` page readers.
- [Browser](browser.md): governed browser agent.
- [Computer use](computer-use.md): sandboxed Linux desktop over screenshots, mouse and keyboard.
- [Code workers](code-workers.md): supervised coding-agent workers.
- [Sandboxes](sandboxes.md): isolated command and file execution.
- [Managed sandboxes](hosted-sandboxes.md): Daytona and E2B machines.
- [Gong](gong.md): call data.
- [monday.com](monday.md): boards, groups, items and updates (approval for writes).
- [ClickUp](clickup.md): workspaces, spaces, lists and tasks (approval for writes).
- [Asana](asana.md): workspaces, projects and tasks (approval for writes).
- [BambooHR](bamboohr.md): directory and time-off requests (approval for writes).
<!-- /cards -->

## When to use

- **An agent needs tools you did not write:** [Choose a source](#choose-a-source).
- **Search, fetch or browser?** [Search](web-search.md) finds pages, [`web_fetch`](read-web-pages.md#read-web-pages) reads one, the [browser](browser.md) clicks and types.

## When not to use

- **One tool with your own logic:** write it with `tool()` ([Tools](../../components/tools.md)).
- **Remembering between runs:** use [Memory stores](../../memory/stores.md).

## Choose a source

| If you want | Read | Tested example |
| --- | --- | --- |
| Tools a vendor already ships as an MCP server | [MCP servers](mcp.md) | [mcp/minimal.ts](../../../../examples/docs/integrations/tools/it1/mcp/minimal.ts) |
| A vetted server and its setup line | [MCP server catalog](mcp-catalog.md) | [mcp-catalog.ts](../../../../examples/docs/integrations/tools/mcp-catalog.ts) |
| To offer your own tools, or an agent, to MCP clients | [Serve tools over MCP](mcp-server.md) | [mcp/serve/orders.ts](../../../../examples/docs/integrations/tools/it1/mcp/serve/orders.ts) |
| To call your own HTTP API from an agent | [OpenAPI tools](openapi.md) | [openapi/minimal.ts](../../../../examples/docs/integrations/tools/it1/openapi/minimal.ts) |
| To query a Postgres or SQLite database | [SQL databases](sql.md) | [sql.ts](../../../../examples/docs/integrations/tools/sql.ts) |
| To read and update Salesforce records, with approval for writes | [Salesforce](salesforce.md) | [salesforce.ts](../../../../examples/docs/integrations/tools/salesforce.ts) |
| To list, triage and resolve Sentry issues, with approval for writes | [Sentry](sentry.md) | [sentry.ts](../../../../examples/docs/integrations/tools/sentry.ts) |
| An agent that reads, edits and runs code in a workspace | [The built-in toolkit](built-in-toolkit.md) | [toolkit/minimal.ts](../../../../examples/docs/integrations/tools/it1/toolkit/minimal.ts) |
| File and shell tools that ask before changes, with no tool-making tools | [Smaller tool sets](built-in-toolkit.md#smaller-tool-sets) | [toolkit/core-toolkit.ts](../../../../examples/docs/integrations/tools/it1/toolkit/core-toolkit.ts) |
| To give an agent a team's written procedures | [Skills](skills.md) | [skills/minimal.ts](../../../../examples/docs/integrations/tools/it1/skills/minimal.ts) |
| Tools from several MCP servers in one agent | [Several servers in one agent](mcp-options.md#several-servers-in-one-agent) | [mcp/options/connect-and-register-options/two-servers.ts](../../../../examples/docs/integrations/tools/it1/mcp/options/connect-and-register-options/two-servers.ts) |
| To review a new server's tools before any agent gets them | [MCP servers](mcp-options.md#bridge-plans) | [mcp/bridge-plan.ts](../../../../examples/docs/integrations/tools/it1/mcp/bridge-plan.ts) |
| A server's tools only after a reviewer accepts them | [Bridge intake and activation](mcp-options.md#bridge-intake-and-activation) | [mcp/options/bridge-activation/activate.ts](../../../../examples/docs/integrations/tools/it1/mcp/options/bridge-activation/activate.ts) |
| An agent that searches the web and reads the pages it finds | [Build a research assistant](../../tutorials/research-assistant.md) | [research-assistant/01-researcher.ts](../../../../examples/docs/tutorials/research-assistant/01-researcher.ts) |
| To run commands without touching your files | [Sandboxes](sandboxes.md) | [Cookbook 17](../../../../examples/cookbook/17-sandboxed-coding-helper/README.md) |
| To delegate work to another coding agent | [Code workers](code-workers.md) | [Cookbook 52](../../../../examples/cookbook/52-supervise-cli-subagents/README.md) |
| To search, read and update Jira or Linear issues | [Jira and Linear](jira-linear.md) | [jira-linear.ts](../../../../examples/docs/integrations/tools/jira-linear.ts) |
| To list, search and book Google Calendar events | [Google Calendar](google-calendar.md) | [google-calendar.ts](../../../../examples/docs/integrations/tools/google-calendar.ts) |
| GitHub issues and pull requests | [GitHub](github.md) | [github.ts](../../../../examples/docs/integrations/tools/github.ts) |
| Notion pages | [Notion](notion.md) | [notion.ts](../../../../examples/docs/integrations/tools/notion.ts) |
| To search, read and update Confluence pages, or load them for retrieval | [Confluence](confluence.md) | [confluence.ts](../../../../examples/docs/integrations/tools/confluence.ts) |
| To search HubSpot contacts, companies, deals and tickets, and add notes after approval | [HubSpot](hubspot.md) | [hubspot.ts](../../../../examples/docs/integrations/tools/hubspot.ts) |
| To read and update records in an Airtable base | [Airtable](airtable.md) | [airtable.ts](../../../../examples/docs/integrations/tools/airtable.ts) |
| To search and update deals, people and notes in Pipedrive | [Pipedrive](pipedrive.md) | [pipedrive.ts](../../../../examples/docs/integrations/tools/pipedrive.ts) |
| To search X posts and publish replies | [X (Twitter)](twitter.md) | [twitter.ts](../../../../examples/docs/integrations/tools/twitter.ts) |
| To read a Google Doc and manage Google Tasks | [Google Docs and Google Tasks](google-docs-tasks.md) | [google-docs-tasks.ts](../../../../examples/docs/integrations/tools/google-docs-tasks.ts) |
| To search ServiceNow incidents and knowledge articles, and add work notes after approval | [ServiceNow](servicenow.md) | [servicenow.ts](../../../../examples/docs/integrations/tools/servicenow.ts) |
| To search Shopify products and orders, and add an order note or adjust inventory after approval | [Shopify](shopify.md) | [shopify.ts](../../../../examples/docs/integrations/tools/shopify.ts) |
| To read Supabase tables and Storage files, and insert, update or delete rows after approval | [Supabase](supabase.md) | [supabase.ts](../../../../examples/docs/integrations/tools/supabase.ts) |
| To read Smartsheet sheets and rows, and add rows or comments after approval | [Smartsheet](smartsheet.md) | [smartsheet.ts](../../../../examples/docs/integrations/tools/smartsheet.ts) |
| To search YouTube, read videos and comments, and reply or add to playlists | [YouTube](youtube.md) | [youtube.ts](../../../../examples/docs/integrations/tools/youtube.ts) |
| To search, read and update Zoho CRM leads, contacts, accounts and deals, and add notes after approval | [Zoho CRM](zoho-crm.md) | [zoho-crm.ts](../../../../examples/docs/integrations/tools/zoho-crm.ts) |
| To list and schedule Zoom meetings | [Zoom](zoom.md) | [zoom.ts](../../../../examples/docs/integrations/tools/zoom.ts) |
| To search and reply to Zendesk tickets | [Zendesk](zendesk.md) | [zendesk.ts](../../../../examples/docs/integrations/tools/zendesk.ts) |
| To read a Discord channel and post to it, with approval for writes | [Discord](discord.md) | [discord.ts](../../../../examples/docs/integrations/tools/discord.ts) |
| To search, read and update GitLab issues and merge requests, with approval for writes | [GitLab](gitlab.md) | [gitlab.ts](../../../../examples/docs/integrations/tools/gitlab.ts) |
| To search Box, read files as text and comment on them, with approval for writes | [Box](box.md) | [box.ts](../../../../examples/docs/integrations/tools/box.ts) |
| To list Calendly events and create single-use scheduling links, with approval for writes | [Calendly](calendly.md) | [calendly.ts](../../../../examples/docs/integrations/tools/calendly.ts) |
| To search tickets and add notes in Freshdesk, with approval for writes | [Freshdesk](freshdesk.md) | [freshdesk.ts](../../../../examples/docs/integrations/tools/freshdesk.ts) |
| To read Help Scout conversations and threads, add notes and reply to customers, with approval for writes | [Help Scout](help-scout.md) | [help-scout.ts](../../../../examples/docs/integrations/tools/help-scout.ts) |
| To read incidents and on-call shifts, and acknowledge or note incidents with approval | [PagerDuty](pagerduty.md) | [pagerduty.ts](../../../../examples/docs/integrations/tools/pagerduty.ts) |
| To read Twilio messages and calls and send a text, with approval for sending | [Twilio](twilio.md) | [twilio.ts](../../../../examples/docs/integrations/tools/twilio.ts) |
| To send a templated email, with approval for the send | [SendGrid](sendgrid.md) | [sendgrid.ts](../../../../examples/docs/integrations/tools/sendgrid.ts) |
| To find CRM records in Attio and add notes, with approval for writes | [Attio](attio.md) | [attio.ts](../../../../examples/docs/integrations/tools/attio.ts) |
| To search Reddit and reply to posts | [Reddit](reddit.md) | [reddit.ts](../../../../examples/docs/integrations/tools/reddit.ts) |
| To search, read and write Dropbox files | [Dropbox](dropbox.md) | [dropbox.ts](../../../../examples/docs/integrations/tools/dropbox.ts) |
| To read Figma files and comment on designs | [Figma](figma.md) | [figma.ts](../../../../examples/docs/integrations/tools/figma.ts) |
| To read Intercom conversations and brief the team | [Intercom](intercom.md) | [intercom.ts](../../../../examples/docs/integrations/tools/intercom.ts) |
| To read Miro boards and add sticky notes, text and cards, with approval for writes | [Miro](miro.md) | [miro.ts](../../../../examples/docs/integrations/tools/miro.ts) |
| To list Typeform forms, read their responses and create forms, with approval for writes | [Typeform](typeform.md) | [typeform.ts](../../../../examples/docs/integrations/tools/typeform.ts) |
| To find invoices and send a reminder in QuickBooks Online, with approval for writes | [QuickBooks Online](quickbooks.md) | [quickbooks.ts](../../../../examples/docs/integrations/tools/quickbooks.ts) |
| To find Xero contacts and invoices and draft invoices, with approval for writes | [Xero](xero.md) | [xero.ts](../../../../examples/docs/integrations/tools/xero.ts) |
| To find profiles and subscribe them to lists in Klaviyo, with approval for writes | [Klaviyo](klaviyo.md) | [klaviyo.ts](../../../../examples/docs/integrations/tools/klaviyo.ts) |
| To read your LinkedIn organization's posts and comments, and publish posts as a member, with approval for writes | [LinkedIn](linkedin.md) | [linkedin.ts](../../../../examples/docs/integrations/tools/linkedin.ts) |
| To search Datadog logs, query metrics and read monitors and incidents, with approval to post events and silence monitors | [Datadog](datadog.md) | [datadog.ts](../../../../examples/docs/integrations/tools/datadog.ts) |
| To find Okta users and groups, and add a user to a group, with approval for writes | [Okta](okta.md) | [okta.ts](../../../../examples/docs/integrations/tools/okta.ts) |
| To list shared-inbox conversations in Front, and comment, assign, tag and reply with approval | [Front](front.md) | [front.ts](../../../../examples/docs/integrations/tools/front.ts) |
| To list Vercel deployments, read build logs, and redeploy after approval | [Vercel](vercel.md) | [vercel.ts](../../../../examples/docs/integrations/tools/vercel.ts) |
| To read Greenhouse jobs, candidates and applications, and add notes or move an application, with approval for writes | [Greenhouse](greenhouse.md) | [greenhouse.ts](../../../../examples/docs/integrations/tools/greenhouse.ts) |

For `web_fetch`, `web_fetch_many` and writing custom tools, see [Read web pages with web_fetch](read-web-pages.md).
