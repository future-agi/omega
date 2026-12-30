// "Browse the web inside an allow-list": one test per step, in a real Chromium against the two
// practice sites on loopback. Each checks the step's Checkpoint lines, what the sites received, and
// what the model was shown.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { resolveChromiumExecutablePath } from "@future-agi/omega-browser-tools-provider";
import { createProviderFromModel, runAgent, type RunOutput, type ToolApprovalRequest } from "@future-agi/omega-core";
import { MODELS } from "../../_shared/models.ts";
import { type RecordedRequest, replyExchange } from "@future-agi/omega-core/testing";
import { createShopBrowser, INSTRUCTIONS } from "./01-allow-one-site.ts";
import { main as browseAndExtract } from "./02-browse-and-extract.ts";
import { AGENTS } from "./03-refuse-a-redirect.ts";
import { approveWithAPerson, askOnTheTerminal } from "./04-approve-a-form-post.ts";
import {
  browserStartFailure,
  INSTALL_CHROMIUM,
  main as checkpoint,
  modelView,
  scriptedPerson,
  STEPS,
  withBrowserReplay as withReplay
} from "./checkpoint.ts";
import { providerFromCommandLine, withPracticeSites } from "./model.ts";
import {
  BROWSER_TOOLS,
  CHEAPEST,
  LANDED_OFF_LIST,
  LISTED,
  NOT_SENT,
  QUESTION,
  LINKS,
  SENT,
  step2,
  step3HostGateOnly,
  step3WithBoundary,
  STOPPED
} from "./replies.ts";
import { LAMPS, startPracticeSites } from "./sites.ts";

const lines = (log: { mock: { calls: { arguments: unknown[] }[] } }) => log.mock.calls.map((c) => String(c.arguments[0]));

test("checkpoint 1: the shop opens; the other site is refused before the browser contacts it", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests, sites } = await checkpoint("1");
  assert.deepEqual(lines(log), [
    'browser_open: ran, now on "Lamp shop"',
    "browser_open: refused (navigation blocked: 'localhost' is not on the allow-list [127.0.0.1])",
    `answer: ${LISTED}`,
    "the other site received: nothing"
  ]);
  assert.equal(requests.length, 3);
  assert.deepEqual(requests[0]!.view.tools, BROWSER_TOOLS, "the governed agent offers four tools");
  assert.equal(requests[0]!.view.system, INSTRUCTIONS);
  const page = JSON.parse(requests[1]!.view.toolResults[0]!.output) as { title: string };
  assert.equal(page.title, "Lamp shop", "the model read the shop's real page");
  assert.match(requests[2]!.view.toolResults.at(-1)!.output, /^\{"approval":"rejected"/, "the gate refused it; the tool never ran");
  assert.deepEqual((result as RunOutput).toolResults.map((call) => call.ok), [true, false]);
  assert.deepEqual(sites.shopRequests, ["GET /"]);
  assert.deepEqual(sites.otherRequests, [], "the browser never contacted the other site");
});

test("checkpoint 2: the model reads the table, clicks the desk lamp's link, answers from its page", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests, sites } = await checkpoint("2");
  assert.deepEqual(lines(log), [
    'browser_open: ran, now on "Lamp shop"',
    'browser_click: ran, now on "Desk lamp"',
    `answer: ${CHEAPEST}`,
    "the shop received: GET /, GET /lamps/desk-lamp"
  ]);
  const page = JSON.parse(requests[1]!.view.toolResults[0]!.output) as {
    visibleTables: { items: { headers: string[][]; rows: string[][] }[] };
    accessibilitySnapshot: string;
  };
  assert.deepEqual(page.visibleTables.items[0]!.headers, [["Lamp", "Price", "In stock"]]);
  assert.deepEqual(page.visibleTables.items[0]!.rows, LAMPS.map((lamp) => [lamp.name, lamp.price, String(lamp.stock)]));
  assert.match(page.accessibilitySnapshot, /link "Desk lamp" \[ref=s1_e\d+\]/, "the link the model clicked, with its ref");
  const click = (result as RunOutput).toolResults[1]!;
  assert.equal((click.content as { url: string }).url, new URL("/lamps/desk-lamp", sites.shop).href);
  assert.match(requests[2]!.view.toolResults.at(-1)!.output, /Ships within 2 days\./);
});

test("the model view of step 2: the table as rows, the link in the accessibility tree, and the click", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await modelView(), [
    "the page the model read, in part:",
    "  title: Lamp shop",
    "  table: Lamp | Price | In stock",
    "         Reading lamp | 35.00 | 0",
    "         Desk lamp | 42.00 | 3",
    "         Floor lamp | 89.00 | 5",
    '  accessibility tree: - link "Desk lamp" [ref=s1_e17] [cursor=pointer]:',
    `the model's next call: browser_click ${JSON.stringify(LINKS.deskLamp)}`
  ]);
});

test("checkpoint 3: the host gate alone follows the redirect; the origin boundary stops it", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests, sites } = await checkpoint("3");
  assert.deepEqual(lines(log), [
    "host gate only",
    '  browser_open: ran, now on "Lamp shop"',
    '  browser_click: ran, now on "Price match"',
    "  browser_click: refused (act-on-page blocked: live page 'localhost' is not on the allow-list (navigation-provenance gate))",
    `  answer: ${LANDED_OFF_LIST}`,
    "host gate and origin boundary",
    '  browser_open: ran, now on "Lamp shop"',
    "  browser_click: failed (Browser request denied by the allowed-origin policy: http://localhost:<port>)",
    `  answer: ${STOPPED}`,
    "the other site received: GET /price-match"
  ]);
  const [hostGateOnly, withBoundary] = result as RunOutput[];
  assert.equal(hostGateOnly!.content, LANDED_OFF_LIST);
  assert.equal(withBoundary!.content, STOPPED);
  assert.match(requests[3]!.view.toolResults.at(-1)!.output, /"approval":"rejected".*navigation-provenance gate/);
  const refusal = requests[6]!.view.toolResults.at(-1)!.output;
  assert.match(refusal, /Browser request denied by the allowed-origin policy/);
  assert.ok(refusal.includes(new URL(sites.other).origin), "the model is told which origin the boundary refused");
  assert.deepEqual(sites.otherRequests, ["GET /price-match"], "one request in all: the first run's");
});

test("step 3: run alone, each agent's effect on the other site", async () => {
  const expected = { "host gate only": ["GET /price-match"], "host gate and origin boundary": [] };
  const recorded = { "host gate only": step3HostGateOnly, "host gate and origin boundary": step3WithBoundary };
  for (const [label, create] of AGENTS) {
    const sites = await startPracticeSites();
    const browserAgent = create(sites.shop, MODELS.openai);
    try {
      await withReplay({ exchanges: recorded[label](sites) }, () =>
        browserAgent.run(`Open ${sites.shop}, follow its Price match link and apply it to the desk lamp.`));
      assert.deepEqual(sites.otherRequests, expected[label], label);
      assert.deepEqual(sites.shopRequests, ["GET /", "GET /go/price-match"], `${label}: the shop sent the redirect`);
    } finally {
      await browserAgent.close();
      await sites.close();
    }
  }
});

test("checkpoint 4: a person approves the click that posts the form; a refused click posts nothing", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests, sites } = await checkpoint("4");
  const typed = `browser_type {"label":"Message","text":"${QUESTION}"} on /contact`;
  assert.deepEqual(lines(log), [
    "a person who approves both actions",
    `asked a person: ${typed}: yes`,
    'asked a person: browser_click {"text":"Send"} on /contact: yes',
    'browser_open: ran, now on "Contact us"',
    'browser_type: ran, now on "Contact us"',
    'browser_click: ran, now on "Message sent"',
    `answer: ${SENT}`,
    "a person who refuses to send",
    `asked a person: ${typed}: yes`,
    'asked a person: browser_click {"text":"Send"} on /contact: no',
    'browser_open: ran, now on "Contact us"',
    'browser_type: ran, now on "Contact us"',
    "browser_click: refused (A person refused it.)",
    `answer: ${NOT_SENT}`,
    `messages the shop received: ${QUESTION}`
  ]);
  assert.deepEqual(sites.messages, [QUESTION], "only the approved click posted the form");
  assert.equal(sites.shopRequests.filter((request) => request === "POST /contact").length, 1);
  const refused = (result as RunOutput[])[1]!.toolResults[2]!;
  assert.deepEqual(refused.content, { approval: "rejected", reason: "A person refused it." });
  assert.match(requests[7]!.view.toolResults.at(-1)!.output, /"approval":"rejected","reason":"A person refused it."/);
  for (const request of requests) assert.deepEqual(request.view.tools, BROWSER_TOOLS);
});

test("step 4: the person is asked only after the host gate allows a call, and only about acting", async () => {
  const sites = await startPracticeSites();
  const browserAgent = createShopBrowser(sites.shop, MODELS.openai);
  const person = scriptedPerson([true, true, true]);
  const approve = approveWithAPerson(browserAgent, person);
  const ask = (toolName: string, args: Record<string, string>) =>
    approve({ id: "a1", toolName, callId: "c1", arguments: args, reason: "risk high" } as ToolApprovalRequest, {} as never);
  try {
    const offList = await ask("browser_open", { url: sites.other });
    assert.equal(offList.approved, false);
    assert.equal(offList.reviewerId, "navigation-provenance-policy", "the gate refused it");
    assert.equal((await ask("browser_click", { text: "Send" })).approved, false, "no page is open yet");
    assert.equal((await ask("browser_open", { url: sites.shop })).approved, true);
    assert.equal((await ask("browser_snapshot", {})).approved, true);
    assert.deepEqual(person.asked, [], "reading and refused calls never reach the person");
  } finally {
    await browserAgent.close();
    await sites.close();
  }
});

test("step 4: a yes to everything still cannot open the other site: the authorizer checks the host again", async (t) => {
  t.mock.method(console, "log", () => {});
  const sites = await startPracticeSites();
  const browserAgent = createShopBrowser(sites.shop, MODELS.openai);
  try {
    const exchanges = [
      replyExchange(MODELS.openai, { id: "y1", toolCalls: [{ id: "call_y1", name: "browser_open", arguments: { url: sites.other } }] }),
      replyExchange(MODELS.openai, { id: "y2", text: "I could not open it." }, { toolResultIncludes: ["not on the allow-list"] })
    ];
    const { result } = await withReplay({ exchanges }, () =>
      runAgent(browserAgent.agent, `Open ${sites.other}.`, {
        providers: [createProviderFromModel(MODELS.openai)],
        tools: browserAgent.tools,
        approveTool: () => ({ approved: true, reviewerId: "yes-to-everything" }),
        preActionAuthorizer: browserAgent.authorizer
      }));
    assert.equal(result.toolResults[0]!.ok, false);
    assert.match(result.toolResults[0]!.error ?? "", /not on the allow-list/);
    assert.deepEqual(sites.otherRequests, []);
  } finally {
    await browserAgent.close();
    await sites.close();
  }
});

test("step 4: askOnTheTerminal approves on y or yes, and refuses anything else", async () => {
  for (const [typed, expected] of [["y\n", true], ["YES\n", true], ["\n", false], ["no\n", false]] as const) {
    const input = new PassThrough();
    const output = new PassThrough();
    let shown = "";
    output.on("data", (chunk: Buffer) => { shown += chunk.toString("utf8"); });
    const answer = askOnTheTerminal('browser_click {"text":"Send"} on /contact', input, output);
    input.end(typed);
    assert.equal(await answer, expected, JSON.stringify(typed));
    assert.equal(shown, 'Allow browser_click {"text":"Send"} on /contact? [y/N] ');
  }
});

test("step 2 runs against any shop URL it is given", async (t) => {
  t.mock.method(console, "log", () => {});
  const sites = await startPracticeSites();
  try {
    const { result } = await withReplay({ exchanges: step2(sites) }, () => browseAndExtract(sites.shop));
    assert.equal(result.content, CHEAPEST);
  } finally {
    await sites.close();
  }
});

test("model.ts: a vendor:model argument picks the provider; the practice sites report and stop", async (t) => {
  const keys = { OPENAI_API_KEY: "sk-test", ANTHROPIC_API_KEY: "sk-test" };
  assert.equal(providerFromCommandLine(["node", "step.ts"], keys).id, MODELS.openai);
  assert.equal(providerFromCommandLine(["node", "step.ts", MODELS.anthropic], keys).id, MODELS.anthropic);
  assert.throws(() => providerFromCommandLine(["node", "step.ts"], {}), /needs OPENAI_API_KEY\. Set it, or pass another vendor:model id/);
  assert.throws(() => providerFromCommandLine(["node", "step.ts"], { OMEGA_LIVE_VERTEX: "1" }), /OMEGA_LIVE_VERTEX=1 needs OMEGA_VERTEX_CREDS .* Set it, or pass another vendor:model id/);
  // OMEGA_LIVE_MODEL names the model when the command line does not; an argument wins over it and over OMEGA_LIVE_VERTEX.
  assert.equal(providerFromCommandLine(["node", "step.ts"], { ...keys, OMEGA_LIVE_MODEL: MODELS.anthropic }).id, MODELS.anthropic);
  assert.equal(providerFromCommandLine(["node", "step.ts", MODELS.anthropic], { ...keys, OMEGA_LIVE_VERTEX: "1" }).id, MODELS.anthropic);
  const log = t.mock.method(console, "log", () => {});
  const shop = await withPracticeSites(async (sites) => {
    assert.equal((await fetch(sites.shop)).status, 200);
    assert.equal((await fetch(new URL("/nothing", sites.other))).status, 404);
    return sites.shop;
  });
  assert.deepEqual(lines(log), ["the shop received: GET /", "the other site received: GET /nothing"]);
  await assert.rejects(fetch(shop), "the sites are stopped");
  assert.deepEqual(Object.keys(STEPS), ["1", "2", "3", "4"]);
});

/** What the model is shown after a browser_open whose Chromium did not start, as Playwright words it. */
const failedOpen = (error: string) =>
  [{ view: { toolResults: [{ callId: "call_s1-1", output: JSON.stringify({ ok: false, error }) }] } }] as unknown as RecordedRequest[];

test("a browser that did not start: the checkpoint says why and what to install, not the replay's mismatch", () => {
  const missing = browserStartFailure(
    failedOpen(
      "browserType.launch: Executable doesn't exist at /home/me/.cache/ms-playwright/chromium_headless_shell-1223/chrome-headless-shell\n" +
        "╔══════╗\n║ Looks like Playwright was just installed or updated. ║\n║     npx playwright install     ║\n╚══════╝"
    )
  );
  assert.ok(missing !== undefined && missing.startsWith("Chromium is not installed"), missing);
  assert.ok(missing.includes(`\n  ${INSTALL_CHROMIUM}\n`), "the install command from Before you start, on its own line");
  assert.match(missing, /Executable doesn't exist at \/home\/me\/\.cache\/ms-playwright\/chromium_headless_shell-1223\/chrome-headless-shell\)/);
  assert.doesNotMatch(missing, /npx playwright install|╔/, "Playwright's own banner is left out");
  const noLibraries = browserStartFailure(
    failedOpen("browserType.launch: Target page, context or browser has been closed\nerror while loading shared libraries: libnss3.so")
  );
  assert.ok(noLibraries !== undefined && noLibraries.startsWith("Chromium did not start"), noLibraries);
  assert.ok(noLibraries.includes("playwright install --with-deps chromium"));
  const page = JSON.stringify({ ok: true, title: "Lamp shop" });
  assert.equal(browserStartFailure([{ view: { toolResults: [{ callId: "c", output: page }] } }] as unknown as RecordedRequest[]), undefined);
});

test("checkpoint 1 with no Chromium installed exits non-zero with the install command", (t) => {
  const browsers = mkdtempSync(join(tmpdir(), "no-chromium-"));
  t.after(() => rmSync(browsers, { recursive: true, force: true }));
  // An empty PLAYWRIGHT_BROWSERS_PATH hides Playwright's Chromium; the provider would still find a system Chrome.
  const system = resolveChromiumExecutablePath({ bundledPath: join(browsers, "none") });
  if (system !== undefined) return t.skip(`a system browser is installed (${system}), so Chromium cannot be missing here`);
  const repo = fileURLToPath(new URL("../../../../", import.meta.url));
  const env: NodeJS.ProcessEnv = { ...process.env, PLAYWRIGHT_BROWSERS_PATH: browsers };
  delete env.NODE_TEST_CONTEXT; // set inside a node --test child; the checkpoint is a plain program
  const run = spawnSync(
    process.execPath,
    ["--import", "tsx", "--import", "./examples/docs/_shared/preload.ts", "examples/docs/tutorials/browse-the-web/checkpoint.ts", "1"],
    { cwd: repo, env, encoding: "utf8", timeout: 120_000 }
  );
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stderr, /^Chromium is not installed, so the checkpoint cannot open the practice sites \(browserType\.launch: Executable doesn't exist at /);
  assert.ok(run.stderr.includes(`\n  ${INSTALL_CHROMIUM}\n`), run.stderr);
  assert.doesNotMatch(`${run.stdout}${run.stderr}`, /Wire replay/, "the replay's mismatch is not what the reader sees");
});
