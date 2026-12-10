// The provider methods that take options beyond a tool's arguments: snapshot(), startScreencast()
// and startReporter() (onDownload included), and captureNativeEvidence(), each against a real
// Chromium on loopback; contextOptions.storageState, fed from storageState(), which starts a browser
// signed in; the take-over lock; and bindSessionAllowedOrigins, a boundary per session.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { main as agentLock } from "./agent-lock.ts";
import { main as download } from "./download.ts";
import { jpegSize } from "./jpeg.ts";
import { main as nativeEvidence } from "./native-evidence.ts";
import { EXAMPLES, main as run } from "./run.ts";
import { main as screencast } from "./screencast.ts";
import { main as sessionOrigins } from "./session-origins.ts";
import { main as signedInSession } from "./signed-in-session.ts";
import { main as snapshotOptions } from "./snapshot-options.ts";

async function printed(name: string, t: TestContext): Promise<string[]> {
  const log = t.mock.method(console, "log", () => {});
  await run(name);
  return log.mock.calls.map((call) => String(call.arguments[0]));
}

test("jpegSize reads the width and height from a JPEG's start-of-frame marker", () => {
  // SOI, then an SOF0 segment: length 17, precision 8, height 300, width 400.
  const header = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0x2c, 0x01, 0x90]);
  assert.deepEqual(jpegSize(header.toString("base64")), { width: 400, height: 300 });
});

test("the page's commands run the code the page shows", () => {
  assert.equal(EXAMPLES["snapshot-options"], snapshotOptions);
  assert.equal(EXAMPLES.screencast, screencast);
  assert.equal(EXAMPLES["native-evidence"], nativeEvidence);
  assert.equal(EXAMPLES["signed-in-session"], signedInSession);
  assert.equal(EXAMPLES.download, download);
  assert.equal(EXAMPLES["agent-lock"], agentLock);
  assert.equal(EXAMPLES["session-origins"], sessionOrigins);
});

test("contextOptions.storageState starts a second browser with the first one's sign-in; a browser without it is signed out", async (t) => {
  assert.deepEqual(await printed("signed-in-session", t), [
    "first browser, after signing in: Signed in as ada",
    "saved: cookies session",
    "second browser, from the file: Signed in as ada",
    "a browser without it: Signed out"
  ]);
});

test("snapshot options: the action label, more table rows, no accessibility tree, untracked polls, and per-call caps", async (t) => {
  assert.deepEqual(await printed("snapshot-options", t), [
    "open: action open, 100 rows, accessibility tree true",
    "snapshot: action snapshot, 150 rows, accessibility tree false",
    "untracked snapshot 1: progressGuard false",
    "untracked snapshot 2: progressGuard false",
    "untracked snapshot 3: progressGuard false",
    "tracked snapshots: progressGuard false, then repeated-semantic-state",
    "open the same URL: browser_open blocked reopening the current URL after repeated semantic page states",
    "html kept: 600 chars; accessibility tree cut: true",
    "screenshot: image/png, requested detail high"
  ]);
});

test("screencast options: heartbeat, its gate, frame fields, size and quality, reporter handlers, reporter-only", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { small } = (await run("screencast")) as Awaited<ReturnType<typeof screencast>>;
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "defaults: 5 or more frames in 1 s",
    "last frame: offsetTop 0, cursor default, security neutral",
    "heartbeatIntervalMs 0: fewer than 5 frames",
    "shouldEmitHeartbeat () => false: fewer than 5 frames",
    "maxWidth 400, maxHeight 300: smaller image true, frame.width 1280",
    "quality 10 frame smaller than quality 90: true",
    "onFocus: note; (no name); q",
    "onFieldEdit: note; q",
    "onBlur: called",
    'onClick: button "Save"',
    "onSubmit: q",
    "onLoadingChange: true; false",
    "onNavigation: /search",
    'startReporter: 0 frames, heard scroll; click p "Post 3"'
  ]);
  const jpeg = jpegSize(small.base64);
  assert.ok(jpeg.width <= 400 && jpeg.height <= 300, `maxWidth and maxHeight bound the JPEG: ${jpeg.width}x${jpeg.height}`);
  assert.equal(jpeg.width, 400, "a 1280-wide page is scaled down to the 400 px bound");
});

test("native evidence: redacted console text, query-free network records, each cap, and a bound session", async (t) => {
  assert.deepEqual(await printed("native-evidence", t), [
    'console: log "dashboard loaded"; warning "session token=[REDACTED] expires soon"; log "2 requests done"',
    "network: 6 records for document /dashboard, fetch /api/orders, fetch /api/stock",
    "query strings kept: false",
    "maxConsoleRecords 1: 1 kept, 2 dropped",
    "maxNetworkRecords 2: 2 kept, 4 dropped",
    "maxAccessibilitySnapshotBytes 40: 40 bytes, truncated true",
    "maxDiagnosticChars 150: console 2 kept, 1 dropped, network 1 kept, 5 dropped",
    "maxScreenshotBytes 1000: Native browser evidence screenshot exceeds the 1000-byte limit.",
    "bound after the first page: Native browser evidence capture requires a live page owned by the currently bound session."
  ]);
});

test("onDownload: the server sends the file, and the handler hears it begin and complete", async (t) => {
  // The first line makes the second meaningful: the click did download the file while the stream ran.
  assert.deepEqual(await printed("download", t), [
    "server: orders.csv sent 1 time",
    "onDownload: begin orders.csv, last completed"
  ]);
});

test("the take-over lock refuses the tool methods, evidence and snapshot, lets the tab methods run, and unlocking discards refs", async (t) => {
  assert.deepEqual(await printed("agent-lock", t), [
    "isAgentInputLocked(): true",
    "click: refused, Agent browser input is locked: a human take-over holds control of this page.",
    "captureNativeEvidence: refused, [OMEGA_BROWSER_OBSERVATION_SUSPENDED] Native browser evidence capture is unavailable: observation is suspended during human take-over.",
    "navigateActiveTab: ran",
    "snapshot: refused, [OMEGA_BROWSER_OBSERVATION_SUSPENDED] Native browser evidence capture is unavailable: observation is suspended during human take-over.",
    "click the snapshot's Save ref: refused, the ref is stale",
    "click Save after unlockAgentInput(): clicked Save"
  ]);
});

test("bindSessionAllowedOrigins replaces the provider's list for its session, is fixed once bound, and leaves an unbound session no egress", async (t) => {
  assert.deepEqual(await printed("session-origins", t), [
    "task-a opens http://127.0.0.1:<port>/: Order status",
    "task-a opens https://example.com/: refused, browser_origin_not_allowed",
    "task-a, a second list: Browser allowed origins are immutable for session task-a.",
    "task-b opens https://example.com/: refused, Browser egress is unavailable until the active session has an immutable allowed-origin policy."
  ]);
});
