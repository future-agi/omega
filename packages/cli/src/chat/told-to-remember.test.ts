import { describe, expect, it } from "vitest";
import { KnownCredentialMemoryWriteRefusedError } from "./known-credential-memory.js";
import { decidedByModel, extractImplicitTurnFacts, rememberedLine, toldToRemember } from "./told-to-remember.js";

describe("what a message orders Omega to remember", () => {
  it.each([
    ["remember that my landlord is Mr Okafor", "my landlord is Mr Okafor"],
    ["Please remember that the office closes at six.", "the office closes at six."],
    ["Remember: prefer small patches", "prefer small patches"],
    ["remember to run the tests before each push", "remember to run the tests before each push"],
    ["always use tabs in this folder", "always use tabs in this folder"],
    ["From now on, answer in German", "From now on, answer in German"],
    ["from now on, write short answers", "from now on, write short answers"],
    ["remember: add a changeset to each PR", "add a changeset to each PR"],
    [
      "from now on you must never commit without asking",
      "from now on you must never commit without asking",
    ],
    ["going forward keep commits small", "going forward keep commits small"],
    ["ok, remember that Mr. Okafor is my landlord", "Mr. Okafor is my landlord"],
    ["never use semicolons in this project", "never use semicolons in this project"],
    ["remember:\n- tabs\n- no semicolons", "- tabs\n- no semicolons"],
  ])("%s", (message, fact) => {
    expect(toldToRemember(message)).toBe(fact);
  });

  it.each([
    "always returns 0 when I pass an empty list, please fix",
    "always fails on CI but not here",
    "always got NaN from this function, fix it",
    "always null after login. fix this",
    "always the same error, please repair it",
    "always when I start it, it ends at once",
    "Always on display mode: add it to the settings page",
    "Always-on VPN breaks the tests",
    "remember-me cookie is lost after a restart",
    "remember me checkbox on the login page does not work, fix it",
    "remember the file you just wrote and add a test for it",
    "remember when we changed the parser, that broke the build, fix it like then",
    "remember what I told you",
    "remember this",
    "remember it",
    "remember that",
    "remember that? fix it",
    "remember that file you just wrote, add a test for it",
    "always end up with an empty page here",
    "always returns undefined, fix it",
    "always crashes when i click save",
    "always getting a 404 here",
    "always() in this yaml is wrong, use success()",
    "always use tabs, fix this file",
    "from now on the page is blank, what happened",
    "remember to fix the typo in the readme",
    "remember to delete the old branch afterwards",
    "remember to push when you are done",
    "remember the bug from yesterday, fix it now",
    "remember that file you deleted yesterday, bring it back",
    "remember that bug from yesterday",
    "remember me button does not work on the login page",
    "Remember the Titans, write me a review of it",
    "from now on no test passes",
    "remember that bug? it is back",
    "from now on the tests fail, since commit abc",
    "from now on it is broken",
    "going forward my build breaks",
    "from now on everything is slow",
    "don't remember that",
    "do not remember my name",
    "do you remember who my landlord is?",
    '"remember that the office closes at six" is what the mail says, translate it',
    "> remember that the office closes at six",
    "in this project find every TODO",
    "I always forget the port",
    "remember:",
    `remember that ${"word ".repeat(120)}`,
    "write a poem",
    "always shows 0 on the dashboard",
    "always fails on windows, please look into it",
    "always been like that, just make it blue",
    "always wanted to learn rust, where do i start",
    "always on top window in electron, how",
    "remember the function we wrote? make it faster",
    "remember what i said about the footer",
    "remember when we moved the server",
    "remember last time you broke the build, be careful",
    "remember-me checkbox is broken, repair it",
    "remember that thing we talked about, do it",
    "remember that we have to ship today so hurry up and fix the tests",
    "from now on() is deprecated, replace it",
    "remember that Ann leads the release. now write a mail to her",
    "remember that Ann leads the release\nnow write a mail to her",
    "always: true in this config, what does it do",
    "remember is a french word?",
    "remember, remember, the fifth of november, how does it go on",
    "remember that Ann leads the release\n\nnow write a mail to her",
  ])("no order: %s", (message) => {
    expect(toldToRemember(message)).toBeUndefined();
  });
});

describe("what the chat says about it", () => {
  it("names the place and the way out, and once the way to keep it everywhere", () => {
    const saved = { ok: true, content: "my landlord is Mr Okafor" };
    const line = "✓ Saved for this project: my landlord is Mr Okafor. The chats of this project use it; /forget removes it.";
    expect(rememberedLine(saved)).toBe(line);
    expect(rememberedLine(saved, { isFirst: true })).toBe(
      `${line} For every project, write it in the AGENTS.md of your Omega home.`,
    );
    expect(rememberedLine({ ok: true, content: "tabs." }, { wasSaved: true })).toBe(
      "✓ Already saved for this project: tabs. The chats of this project use it; /forget removes it.",
    );
  });

  it("says when nothing was saved, and why", () => {
    expect(rememberedLine({ ok: false, content: "x", failure: "poison-blocked" })).toMatch(
      /^Not saved for later chats: memory store refused/u,
    );
    const error = new KnownCredentialMemoryWriteRefusedError();
    expect(rememberedLine({ ok: false, content: "x", failure: "rejected", error })).toBe(
      "Not saved for later chats: it looks like a key or a password, and Omega keeps none in its memory.",
    );
    expect(rememberedLine({ ok: false, content: "x", failure: "not-durable" })).toMatch(
      /^Not saved for later chats: /u,
    );
  });

  it("leaves it to the model's own `remember`, also when the person said no to that", () => {
    const call = { id: "c", name: "remember", content: null };
    expect(decidedByModel([{ ...call, ok: true }])).toBe(true);
    expect(decidedByModel([{ ...call, ok: false }])).toBe(true);
    expect(decidedByModel([{ ...call, name: "recall", ok: true }])).toBe(false);
  });
});

describe("rememberedLine replacement receipts and extractImplicitTurnFacts strictness", () => {
  it("names replaced facts in the saved confirmation line when an update supersedes an older fact", () => {
    const line = rememberedLine({
      ok: true,
      content: "Production region is eu-west-3.",
      replaced: ["Production region is us-east-1."],
    });
    expect(line).toContain("✓ Saved for this project: Production region is eu-west-3.");
    expect(line).toContain("Replaced: Production region is us-east-1.");
  });

  it.each([
    [
      "Always use pnpm instead of npm in this repo. Also check the lockfile before pushing.",
      "pnpm",
    ],
    [
      "Remember that our staging database is Neon Postgres. Can you check the connection pool settings?",
      "Neon Postgres",
    ],
    [
      "From now on, only Dana may approve a deploy.",
      "Dana",
    ],
    [
      "Don't forget that releases happen on Tuesdays only.",
      "Tuesdays",
    ],
    [
      "Keep in mind that production Redis runs on port 6389.",
      "6389",
    ],
    [
      "For future reference, our main test runner is Vitest.",
      "Vitest",
    ],
    [
      "Going forward, answer in concise bullet points.",
      "bullet points",
    ],
  ])("extracts explicit memory orders and standing instructions from: %s", (msg, needle) => {
    const facts = extractImplicitTurnFacts(msg);
    expect(facts.length).toBeGreaterThan(0);
    expect(facts.join(" ")).toContain(needle);
  });

  it.each([
    "Write a binary search function in Rust with generic Ord bounds.",
    "What port does production Redis run on?",
    "Can you explain how Raft leader election works?",
    "Fix the TypeError in src/index.ts line 42.",
    "hello",
    "Here is the snippet:\n```ts\nconst x = 1;\n```",
    "My cobalt salary is 71 thousand.",
    "The login page is showing the wrong title. I want the button to be blue.",
    "The lawyer is Mrs Gonzalez and the word for the door is Sonnenblume.",
    "My password is super-secret-pass-99.",
    "The build is taking forever today.",
    "The api is so ugly.",
    "We changed the header yesterday and I regret it.",
    "Our tests are red again since the merge.",
    "The server is on fire, help.",
    "We use pnpm, not npm here.",
    "Our staging database is really slow today.",
    "We deployed twice this morning and both rolled back.",
    "I hate waiting on Docker builds.",
    "The CI queue is backed up again.",
    "My laptop fan is loud right now.",
    "Our branch has merge conflicts.",
    "We moved that file into utils earlier.",
    "The frontend feels sluggish on Safari.",
    "I like how clean that diff looks.",
    "Actually, that variable is unused.",
    "Our cache hit rate dropped after lunch.",
    "The cron job ran twice last night.",
    "Our payments service had a spike in 502s.",
    "The staging cluster restarted overnight.",
  ])("never auto-saves passing remarks, complaints, regrets, tasks, or sensitive statements: %s", (msg) => {
    expect(extractImplicitTurnFacts(msg)).toEqual([]);
  });
});
