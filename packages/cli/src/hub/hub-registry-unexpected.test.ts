// What `omega hub` says when something answers in the registry's place, or the registry answers in a shape the command
// does not know: one line with the host and the status, never the body, the token or a sentence about Omega's own code.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { pluginCommand } from "../plugin-command.js";
import { hubCommand } from "./hub-command.js";
import { captureIo, tempHub } from "./hub-test-support.js";
import { RegistryClient } from "./registry/client.js";
import { TEST_TOKEN } from "./registry/registry-test-server.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

const REGISTRY = "https://hub.example.test/omega-hub/v1";
const LINE = "the registry at hub.example.test gave an unexpected answer (HTTP 200).";
const FIX = "Check the address (--registry or OMEGA_HUB_REGISTRY), or try again later.";
const MARK = "PRIVATE-PAGE-TEXT";
const BLOCKLIST = { schema: "omega-hub-blocklist/v1", generatedAt: "", entries: [], digests: [] };
const ID = "0b0e7f3a-1111-4222-8333-444455556666";
const REF = "hub:future-agi/first-agent";
const DISCLOSURE = {
  summary: "Runs on a scripted model.",
  network: "None.",
  files: "None.",
  shell: "None.",
  background: "None.",
  credentials: "None.",
};
const ENTRY = {
  ref: "future-agi/first-agent",
  publisher: { handle: "future-agi", tier: "official" },
  name: "first-agent",
  kind: "agent",
  latestVersion: "1.0.0",
};
const VERSION = {
  version: "1.0.0",
  status: "approved",
  digest: `sha256:${"a".repeat(64)}`,
  bundleSha256: "b".repeat(64),
  manifest: {},
  disclosure: null,
};

type Answers = Record<string, unknown>;

/** Runs a command against a registry that gives `answers` by path (a string is sent as it is), and `null` elsewhere. `status` is for the last path asked for in `answers`. */
async function run(args: string[], answers: Answers, options: { status?: number } = {}) {
  const hub = tempHub(["first-agent"]);
  const xdg = mkdtempSync(path.join(os.tmpdir(), "omega-hub-xdg-"));
  cleanups.push(hub.cleanup, () => rmSync(xdg, { recursive: true, force: true }));
  const entryDir = path.join(hub.hubDir, "first-agent");
  const manifest = path.join(entryDir, "omega.hub.json");
  writeFileSync(
    manifest,
    JSON.stringify({
      ...JSON.parse(readFileSync(manifest, "utf8")),
      version: "1.0.0",
      disclosure: DISCLOSURE,
    }),
  );
  mkdirSync(path.join(hub.work, ".omega"));
  writeFileSync(
    path.join(hub.work, ".omega", "hub.lock.json"),
    JSON.stringify({ entries: { "first-agent": { source: `${REF}@1.0.0` } } }),
  );
  const fetchStub = (async (input: string | URL) => {
    const route = new URL(String(input)).pathname.replace("/omega-hub/v1", "");
    const answer = answers[route] ?? (route === "/blocklist" ? BLOCKLIST : null);
    return new Response(typeof answer === "string" ? answer : JSON.stringify(answer), {
      status:
        route === (Object.keys(answers).at(-1) ?? route) && route !== "/blocklist"
          ? (options.status ?? 200)
          : 200,
    });
  }) as typeof fetch;
  const env = {
    XDG_CONFIG_HOME: path.join(xdg, "config"),
    XDG_CACHE_HOME: path.join(xdg, "cache"),
    OMEGA_HUB_REGISTRY: REGISTRY,
    OMEGA_HUB_TOKEN: TEST_TOKEN,
  };
  const { io, text } = captureIo({
    cwd: hub.work,
    env,
    fetch: fetchStub,
    publishCheck: async () => 0,
    readStdin: async () => TEST_TOKEN,
    sleep: async () => {},
  });
  const command = args.map((arg) => (arg === "<entry>" ? entryDir : arg));
  const code =
    command[0] === "plugins"
      ? await pluginCommand(command.slice(1), {
          cwd: hub.work,
          env,
          fetch: fetchStub,
          stdout: io.stdout!,
        })
      : await hubCommand(command, io);
  const shown = text();
  expect(shown).not.toContain(MARK);
  expect(shown).not.toContain(TEST_TOKEN);
  expect(shown).not.toMatch(/undefined|not iterable|is not a function|valid JSON|Cannot read/);
  const cache = path.join(xdg, "cache", "omega", "hub", "blocklist.json");
  const cached = existsSync(cache) ? readFileSync(cache, "utf8") : "";
  expect(cached).not.toContain(TEST_TOKEN);
  return {
    code,
    text: shown,
    stored: existsSync(path.join(xdg, "config", "omega", "hub.json")),
    cached,
  };
}

/** Another program's page, and JSON that is not the answer asked for. */
const ODD: [string, unknown][] = [
  ["a page", `<!doctype html><title>${MARK}</title>`],
  ["nothing", ""],
  ["null", "null"],
  ["a text", JSON.stringify(MARK)],
  ["another object", { detail: MARK }],
  ["a list of nothing", [null]],
];

describe("an answer the command does not know", () => {
  it.each(ODD)("omega hub login: %s", async (_name, answer) => {
    const got = await run(["login", "--token-stdin"], { "/me": answer });
    expect(got).toMatchObject({
      code: 1,
      text: `omega hub login: ${LINE} ${FIX} Nothing was stored.\n`,
      stored: false,
    });
  });

  it("omega hub login stores nothing when only a part of the answer is missing", async () => {
    for (const me of [
      { user: {}, token: null },
      { publishers: [], token: { publisher: "future-agi" } },
      { user: {}, publishers: [null] },
      { user: {}, publishers: [], token: { publisher: 7 } },
    ]) {
      expect(await run(["login", "--token-stdin"], { "/me": me })).toMatchObject({
        code: 1,
        stored: false,
      });
    }
    expect(
      await run(["login", "--token-stdin"], { "/me": { user: {}, publishers: [] } }),
    ).toMatchObject({ code: 0, stored: true });
  });

  it.each(ODD)("the commands that read the registry: %s", async (_name, answer) => {
    const entry = "/entries/future-agi/first-agent";
    for (const [args, route, line] of [
      [["list"], "/entries", `omega hub list: ${LINE} ${FIX}`],
      [["search", "agent", "--json"], "/entries", `omega hub search: ${LINE} ${FIX}`],
      [["plugins", "search", "agent"], "/entries", `omega plugins: ${LINE}`],
      [["show", REF], entry, `${LINE} ${FIX}`],
      [["show", `${REF}@1.0.0`], `${entry}/versions/1.0.0`, `${LINE} ${FIX}`],
      [["add", REF], entry, `${LINE} ${FIX}`],
      [["run", REF], entry, `${LINE} ${FIX}`],
      [["new", "my-agent", "--from", REF], entry, `${LINE} ${FIX}`],
      [["status"], "/submissions", `omega hub status: ${LINE} ${FIX}`],
      [["status", ID], `/submissions/${ID}`, `omega hub status: ${LINE} ${FIX}`],
      [["publish", "<entry>"], "/me", `omega hub publish: ${LINE} ${FIX}`],
    ] as [string[], string, string][]) {
      const got = await run(args, { [entry]: ENTRY, [route]: answer });
      expect(got, args.join(" ")).toMatchObject({ code: 1, text: `${line}\n` });
    }
    const outdated = await run(["outdated"], { [entry]: answer });
    expect(outdated.code).toBe(1);
    expect(outdated.text).toContain(`could not be checked: ${LINE} ${FIX}`);
  });

  it("after an upload, the line says to look before publishing again", async () => {
    const me = { publishers: [{ handle: "future-agi" }] };
    for (const status of [200, 502]) {
      const got = await run(
        ["publish", "<entry>"],
        { "/me": me, "/submissions": `<p>${MARK}` },
        { status },
      );
      expect(got.code).toBe(1);
      expect(got.text).toContain(
        `${LINE.replace("200", String(status))} The upload may have arrived: look with omega hub status before you publish again.`,
      );
    }
  });

  it("an error without the registry's own words names the host too, and `null` in its place breaks nothing", async () => {
    for (const body of ["null", `<p>${MARK}`, "[]"]) {
      const got = await run(["list"], { "/entries": body }, { status: 502 });
      expect(got).toMatchObject({
        code: 1,
        text: `omega hub list: the registry at hub.example.test gave an unexpected answer (HTTP 502). ${FIX}\n`,
      });
    }
    for (const status of [301, 404, 410])
      expect((await run(["show", REF], {}, { status })).code).toBe(status === 404 ? 3 : 1);
    expect(await run(["login", "--token-stdin"], { "/me": "null" }, { status: 401 })).toMatchObject(
      {
        code: 1,
        text: `The registry at ${REGISTRY} did not accept the token: HTTP 401 Nothing was stored.\n`,
      },
    );
  });
});

describe("an answer that leaves out what is optional", () => {
  it("still lists, shows and checks", async () => {
    const entry = "/entries/future-agi/first-agent";
    expect((await run(["list"], { "/entries": { results: [ENTRY] } })).code).toBe(0);
    expect(
      (
        await run(["show", `${REF}@1.0.0`], {
          [entry]: ENTRY,
          [`${entry}/versions/1.0.0`]: VERSION,
        })
      ).code,
    ).toBe(0);
    expect((await run(["show", REF], { [entry]: { ...ENTRY, latest: null } })).text).toContain(
      "has no installable version",
    );
    expect(
      (
        await run(["show", `${REF}@1.0.0`], {
          [entry]: ENTRY,
          [`${entry}/versions/1.0.0`]: { version: "1.0.0", status: "removed" },
        })
      ).text,
    ).toContain("was removed from the Omega Hub");
    expect(
      (await run(["outdated"], { [entry]: ENTRY, [`${entry}/versions/1.0.0`]: VERSION })).code,
    ).toBe(0);
    expect((await run(["status"], { "/submissions": [] })).code).toBe(0);
  });
});

describe("a registry that repeats the token it was sent", () => {
  const show = "/entries/future-agi/first-agent";
  /** The same JSON with one letter of the token written as an escape. */
  const escaped = (answer: unknown): string =>
    JSON.stringify(answer).replaceAll("ohp_", "\\u006fhp_");
  const commands: [string, string[], string][] = [
    ["login", ["login", "--token-stdin"], "/me"],
    ["status", ["status"], "/submissions"],
    ["list", ["list"], "/entries"],
    ["show", ["show", REF], show],
    ["publish", ["publish", "<entry>"], "/me"],
  ];
  const error = {
    code: "invalid_token",
    message: `${TEST_TOKEN} is revoked.`,
    fix: `Sent: {"token":"${TEST_TOKEN}"}`,
  };
  it.each(commands)("omega hub %s does not show it in the error", async (_name, args, route) => {
    for (const answer of [{ error }, escaped({ error })]) {
      const got = await run(args, { [route]: answer }, { status: 401 });
      expect(got).toMatchObject({ code: 1, stored: false });
      expect(got.text).toContain("[redacted] is revoked.");
    }
  });

  it("does not show it from a good answer or from a move", async () => {
    const me = { user: { email: TEST_TOKEN }, publishers: [{ handle: "acme" }] };
    for (const answer of [me, escaped(me)]) {
      const got = await run(["login", "--token-stdin"], { "/me": answer });
      expect(got).toMatchObject({ code: 0, stored: true });
      expect(got.text).toContain("as [redacted]");
    }
    const listed = { results: [{ ...ENTRY, title: `for ${TEST_TOKEN}` }] };
    for (const answer of [listed, escaped(listed)]) {
      expect((await run(["list"], { "/entries": answer })).text).toContain("for [redacted]");
    }
    await run(["show", REF], { [show]: { movedTo: `future-agi/${TEST_TOKEN}` } }, { status: 301 });
  });

  it.each([
    ["add", ["add", REF]],
    ["outdated", ["outdated"]],
  ] as [string, string[]][])(
    "omega hub %s does not show or keep it from the blocklist",
    async (_name, args) => {
      const removed = {
        ref: "future-agi/first-agent",
        versions: ["1.0.0"],
        digests: [],
        bundleSha256: [],
        category: `for ${TEST_TOKEN}`,
        at: "2026-01-01T00:00:00Z",
      };
      const list = { ...BLOCKLIST, entries: [removed] };
      for (const answer of [JSON.stringify(list), escaped(list)]) {
        const got = await run(args, { "/blocklist": answer });
        expect(got.text).toContain("for [redacted]");
        expect(got.cached).toContain("for [redacted]");
        expect(got.cached).not.toContain("u006fhp_");
      }
      // A list without the token is kept as it was sent.
      const spaced = JSON.stringify(
        { ...BLOCKLIST, entries: [{ ...removed, category: "spam" }] },
        null,
        1,
      );
      expect(
        JSON.parse((await run(args, { "/blocklist": spaced })).cached).registries[REGISTRY]
          .document,
      ).toBe(spaced);
    },
  );

  it("does not show it from the name of a check", async () => {
    const sub = {
      id: ID,
      publisher: "acme",
      channel: "cli",
      status: "approved",
      statusText: "Approved.",
    };
    const answer = { ...sub, checkSummary: { steps: { [TEST_TOKEN]: "ok" } } };
    for (const sent of [answer, escaped(answer)]) {
      const got = await run(["status", ID], { [`/submissions/${ID}`]: sent });
      expect(got.text).toContain("Checks: [redacted] ok");
    }
  });

  it("does not hand on a header that holds it", async () => {
    const headers = {
      "x-omega-hub-bundle-sha256": TEST_TOKEN,
      "x-omega-hub-digest": "sha256:1",
      etag: `"${TEST_TOKEN}"`,
    };
    const answer = (async () => new Response("{}", { headers })) as typeof fetch;
    const client = new RegistryClient(REGISTRY, answer, TEST_TOKEN);
    const bundle = await client.bytes("/bundle", 10);
    expect(bundle.headers.get("x-omega-hub-bundle-sha256")).toBe("[redacted]");
    expect(bundle.headers.get("x-omega-hub-digest")).toBe("sha256:1");
    expect(await client.conditional("/blocklist", null)).toMatchObject({ etag: '"[redacted]"' });
  });
});
