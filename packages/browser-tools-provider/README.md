# @omega/browser-tools-provider

Playwright-backed browser / computer-use tool provider for Omega personal agents, plus the
`omega-governed-browser-agent/v0` integration layer (browser tools + a navigation-provenance
governance gate + a runnable agent).

## Browser executable

The provider drives a **real** browser via Playwright. It prefers Playwright's version-matched
Chromium binary and otherwise uses a standard installed Chrome, Chromium, or Edge executable.
Browser tools are omitted during CLI discovery when neither option is available, so an unavailable
renderer is not advertised as a working capability.

For the most reproducible runtime and the browser package's live tests, install Playwright's
version-matched Chromium:

```sh
pnpm exec playwright install chromium
```

For CI, install it in the setup step before running this package's tests (a full
`pnpm exec playwright install` also works if you use firefox/webkit engines).

## Tabs and popups

Interaction results include `tabs`: session-scoped ids, titles, credential-safe URL origins/paths,
and the active flag. `browser_list_tabs` refreshes this list; `browser_activate_tab({ id })` selects
an existing tab and returns its snapshot. By default a tab or popup that a page opens in answer to an action becomes the
current page, as a desktop browser does, when its address on opening is inside `allowedOrigins`
(`browser_click` waits up to 250 ms for it; a popup that opens on its own stays in the background);
when it closes, the tab it was opened from becomes current again. With `autoActivateNewTabs: false`
new tabs stay in the background (except during a streaming take-over): after `browser_click` opens a
report popup, select its inactive id from `tabs` and pass it to `browser_activate_tab` before reading
the report. The same applies to tabs that were already open when the provider attached to a running
browser. These tools share the provider's session and permission
boundary, refuse model access during human takeover, and do not relax managed popup denial.
An injected provider without tab support reports "Not available in this deployment".

## Console messages and network requests

`browser_console_messages` and `browser_network_requests` read the current tab's recent console messages and
network requests, oldest first, with no flag to turn on. Each tab keeps its newest 200 messages and 500
requests. A message is its type and redacted text. A request is its method, URL as origin and path, resource
type, status, failure code and response size: no headers, bodies or cookies. A request that `allowedOrigins`,
`deniedOrigins` or `denyRequestUrl` refused is marked `refused` and shows only its origin. Console text drops the
query of every URL in it and replaces credential values by key name and header. A request URL is cut at 2048
characters and a call returns at most 100,000 characters of records. A request with no response and not finished
shows its origin only. What happens while a person holds control of the tab, and what an earlier session logged,
is not returned.

## Native dialogs

Native alerts, confirmations, and prompts are reported as a bounded `dialog` with an exact id,
message, type, and `status: "pending"`. The triggering action returns without waiting for the agent
to answer the modal, and the page is not read or screenshotted while it is blocked. Do not retry the
click: call `browser_handle_dialog({ id, accept: true })`, or use `accept: false` to dismiss it.
To answer a prompt, also supply `promptText` (at most 4,000 characters). The result records the
accepted/dismissed `dialogOutcome` and either the updated page or the next pending dialog.
Messages are untrusted site content, not agent instructions. Accepting can submit a form or send
requests: this is a mutating `browser.control` operation under the same optional permission
controller, origin policy, session, and human-takeover boundary as the other browser actions.
Dialog ids cannot be reused after resolution. Injected providers may omit dialog support and then
report "Not available in this deployment".

Managed `navigate`/`act` results and their recorded events also carry the pending `dialog`, so its id
reaches the caller before recording can block. `outcome: "ok"` means the operation was driven, not
that its dialog-dependent side effect completed. While pending, recording omits `capture` and skips
storage-state persistence; ordinary evidence and persistence resume on subsequent operations after
resolution. Direct `recordNavigate`/`recordAction` callers can supply `dialog` in recording options;
Playwright-backed recorders also inspect the provider's synchronous modal state automatically.

## File uploads

`browser_upload_file({ attachmentId, label: "Import CSV" })` attaches one file to an enabled
`input[type=file]`; `selector` and current accessibility `ref` targets also work. Hidden inputs behind
custom pickers are supported. It uses Playwright's byte-payload `setInputFiles`, not a path in the
agent process or browser container. Each file is limited to 10 MiB, with a base filename and MIME type.
File selection can immediately trigger network requests, so upload is a mutating, permission-governed
`browser.control` operation, not a read-only file lookup.

The embedding host must configure `resolveUploadAttachment(attachmentId, boundSessionId)` on the
provider. This trusted callback authorizes ownership and session access, bounds the storage read,
and returns `{ name, mimeType, bytes: Uint8Array }`, or `undefined` to refuse. No resolver means no
upload; model-provided ids are never opened as filesystem paths. Session/page changes or a human
control transition during resolution refuse the upload. Managed hosts must wire this callback in
both ordinary and retained browser-session construction and classify `browser_upload_file` in their
origin/approval/session/takeover guards. Attachment bytes are not echoed into tool results.

## Screenshot coordinates

Tool screenshots default to the current viewport at CSS-pixel scale, including on high-DPI displays.
The result identifies them as `screenshotCoordinateSpace: "viewport-css"`; pass their x/y pixels to
`browser_click` without adding the document's scroll offset. For example, a target at document y=900
appears at image y=200 after scrolling down 700 CSS pixels, so its click uses viewport y=200.

With `screenshotFullPage` (the default), the whole page is attached as a second image labelled as
context only, not for coordinates. The result still reports `screenshotCoordinateSpace: "viewport-css"`
and every x/y refers to the viewport image. The label reaches the model as a text part right before each
image, naming the action and the call's number, and as the `screenshotImages` field of the result (for example `["1: viewport, x/y refer to this image",
"2: full-page context, not for coordinates"]`). The context image shows the whole page, including filled
fields out of view: set `screenshotFullPage: false` for pages that hold secrets. The Vertex Gemini stream
leaves tool-result images out (`screenshotMediaOmitted`, reason `provider_unsupported`). A full-page capture over `maxScreenshotBytes` is dropped
alone. Production callers can keep automatic screenshots disabled and request pixels explicitly with
`includeScreenshot: true`.

## Takeover downloads

Every Playwright download update carries the same opaque `id`, filename and URL from begin through
completion or cancellation. The session stream strips URL queries/fragments and queues updates per
id, coalescing a file's updates before delivery without dropping other files. It retains the existing
single `download` field, delivering queued files on successive frames. Hosts should preserve `id`
through their stream parser and use it for shelf reconciliation and rendering, not the filename or URL.
Legacy injected sources may omit `id`; those updates are queued without coalescing.

## Container storage restoration

Persisted account state seeds each adopted container context once. Local storage is restored on
short-lived, locally fulfilled pages, not replayed on later application documents; already populated
origins keep their live state. Changes, removals and logout clears survive navigation, new tabs and
warm CDP reattachment. An internal session cookie at `omega-storage.invalid` records restoration
for the remote context and is excluded from the provider's exported storage state.

## Container-capacity fallback

When a session falls back to an in-process browser because no container is available, its healthy
page and tabs stay in that browser for the session. Another session releasing a container slot does
not migrate or discard its unsaved work. Switching sessions, changing the required policy context,
or losing the fallback browser still requires a fresh attachment.

## Stopping an action

Browser input and navigation tools forward `ToolExecutionContext.signal` to the Playwright provider.
Direct callers can pass an optional `AbortSignal` as the second argument to `open`, `click`, `type`,
`fillForm`, `scroll`, `pressKey`, `hover`, `selectOption`, and `navigate`.
An already-aborted signal refuses the action before opening a page. Aborting a pending action closes
**that action's tab**, including when attached over CDP, to interrupt Playwright's actionability wait;
it does not close other tabs or the shared browser. Unsaved work in the interrupted tab can be lost.
Multi-stage typing/form input checks cancellation before Enter, the next field, or submission.
Cancellation does not undo input or requests already sent to the site. Injected custom providers must
honor the forwarded signal themselves.

## Tests

```sh
pnpm test
```

The suite includes one **live-browser** end-to-end test that actually launches chromium, navigates
to a local fixture server, types/clicks, and reads the resulting DOM back through the governance
gate. If chromium is not installed, that single test is **skipped** with a visible reason (see the
`console.warn` at the top of `src/governed-agent.test.ts`) instead of failing — so the monorepo
suite stays honest on machines without browsers. Install chromium (above) to run it for real. All
the governance / authorizer tests need no browser and always run.
