import { describe, expect, it } from "vitest";
import {
  estimateContextTokens,
  estimateMessageTokens,
  estimatePromptOverheadTokens,
} from "./context-budget.js";
import { droppedActionsDigest, droppedContextDigest } from "./context-dropped-digest.js";
import { ContextOverflowGuard } from "./context-overflow-guard.js";
import { finishedCallsText, noteToolMessage } from "./context-dropped-digest.js";
import type { JsonObject, Message } from "./types.js";

let ids = 0;
const step = (name: string, args: JsonObject, content: string): Message[] => {
  const id = `g${(ids += 1)}`;
  const answer: Message = { role: "tool", name, toolCallId: id, content: JSON.stringify(content) };
  // As the runtime notes it for each call it makes.
  noteToolMessage(answer, { toolCallId: id, name, ok: true, content }, readers.has(name));
  return [{ role: "assistant", content: "", toolCalls: [{ id, name, arguments: args }] }, answer];
};
const readers = new Set(["open_invoices", "read_page"]);
const customers = Array.from({ length: 40 }, (_, i) => `Customer ${i + 100}`);
const list = (more = "") =>
  step(
    "open_invoices",
    {},
    customers.map((name, i) => `${name}: ${i + 60} euro${more}`).join("; "),
  );
const letter = (customer: string) =>
  step(
    "send_letter",
    { customer, letter: `Dear ${customer}, ${"please pay. ".repeat(50)}` },
    "Sent.",
  );
const text = (message: Message) => message.content as string;
const noteOf = (messages: readonly Message[]) =>
  messages.map(text).find((content) => content.startsWith("[EARLIER IN THIS TASK]")) ?? "";
const holdsList = (messages: readonly Message[]) =>
  messages.some((message) => message.role === "tool" && text(message).includes("Customer 139: 99"));

/** A run whose transcript grows, cut by one guard before each request. */
function run(window: number, transcript: Message[] = []) {
  const guard = new ContextOverflowGuard();
  const all: Message[] = [
    { role: "system", content: "s" },
    { role: "user", content: "Write to each customer with an open invoice." },
    ...transcript,
  ];
  const request = () =>
    guard.fit({
      providerId: "p",
      limits: { contextTokens: { value: window, source: "test" } } as never,
      messages: [...all],
      tools: [],
      run: { transcript: all, start: 2 },
    });
  return { guard, all, request };
}
/** Each result has its call before it, and each call its result. */
const paired = (messages: readonly Message[]) => {
  const called = messages.flatMap((message) => (message.toolCalls ?? []).map(({ id }) => id));
  const answered = messages.flatMap((message) => message.toolCallId ?? []);
  return JSON.stringify(called) === JSON.stringify(answered);
};

describe("a result that a run still works through", () => {
  it("stays in every request while the letters written from it are left out", () => {
    const { all, request } = run(6_000, list());
    let cuts = 0;
    for (const customer of customers.slice(0, 38)) {
      all.push(...letter(customer));
      const { messages, trim } = request();
      if ((trim?.dropped ?? 0) > 0) cuts += 1;
      expect(holdsList(messages)).toBe(true);
      expect(paired(messages)).toBe(true);
      expect(trim?.fits ?? true).toBe(true);
      expect(noteOf(messages)).not.toContain("open_invoices returned");
    }
    expect(cuts).toBeGreaterThan(1);
  });

  it("stays the same between two cuts, note and all", () => {
    const { all, request } = run(6_000, list());
    let before: readonly Message[] = [];
    for (const customer of customers.slice(0, 38)) {
      all.push(...letter(customer));
      const { messages, trim } = request();
      if (trim === undefined) expect(messages.slice(0, before.length)).toEqual(before);
      before = messages;
    }
  });

  it("stays when the instructions fill most of the window, and the names stand beside it", () => {
    const { all, request } = run(16_000, list());
    all[0] = { role: "system", content: "Be polite to everybody. ".repeat(1_667) };
    for (const [i, customer] of customers.slice(0, 30).entries()) {
      all.push(...letter(customer));
      const { messages, trim } = request();
      expect(holdsList(messages), `letter ${i + 1}`).toBe(true);
      expect(trim?.fits ?? true).toBe(true);
      const said = messages
        .filter(({ role }) => role !== "tool")
        .map((m) => text(m) + JSON.stringify(m.toolCalls ?? ""))
        .join("\n");
      for (const done of customers.slice(0, i + 1)) expect(said).toContain(done);
    }
    expect(noteOf(request().messages)).toContain("Customer 100");
  });

  it("is not kept when it would take more than a quarter of the room, and the note says that it is gone, also after the next cut", () => {
    const { all, request } = run(
      6_000,
      list(`, ${"a customer of ours for a long time ".repeat(4)}`),
    );
    let gone = 0;
    for (const customer of customers.slice(0, 38)) {
      all.push(...letter(customer));
      const { messages } = request();
      const asked = messages.some((message) => message.toolCalls?.[0]?.name === "open_invoices");
      if (asked && holdsList(messages)) continue;
      gone += 1;
      const said = messages.map(text).join("\n");
      expect(said).toMatch(
        /open_invoices returned is no longer here, and your newest steps worked through it\.|Result removed[^\]]*open_invoices[^\]]*Its output is gone/,
      );
    }
    expect(gone).toBeGreaterThan(10);
  });

  it("goes when the run has turned to something else", () => {
    const { all, request } = run(6_000, list());
    for (const customer of customers.slice(0, 20)) all.push(...letter(customer));
    expect(holdsList(request().messages)).toBe(true);
    let left = 0;
    for (let page = 0; page < 30; page += 1) {
      all.push(...step("read_page", { page: `chapter-${page}` }, "A long page. ".repeat(60)));
      const held = left === 0;
      const { messages, trim, removedToolCallIds } = request();
      expect(paired(messages)).toBe(true);
      if (!held || holdsList(messages)) continue;
      left += 1;
      // It left as part of a cut that says so: the same call may run again.
      expect(trim?.dropped).toBeGreaterThan(0);
      expect(removedToolCallIds).toContain(all[3]!.toolCallId);
    }
    expect(left).toBe(1);
  });

  it("stays in a transcript that is shortened in place", () => {
    const guard = new ContextOverflowGuard({ defaultUndeclaredWindowBytes: 16_000 });
    const all: Message[] = [
      { role: "system", content: "s" },
      { role: "user", content: "Write to each customer with an open invoice." },
      ...list(),
    ];
    for (const customer of customers.slice(0, 38)) {
      all.push(...letter(customer));
      const { messages, trim } = guard.fit({
        providerId: "p",
        limits: undefined,
        messages: [...all],
        tools: [],
        run: { transcript: all, start: 2 },
      });
      if ((trim?.dropped ?? 0) > 0) guard.compactDroppedTranscript(all, 2);
      expect(holdsList(messages)).toBe(true);
      expect(paired(messages)).toBe(true);
    }
    expect(all.length).toBeLessThan(70);
    expect(holdsList(all)).toBe(true);
  });
});

it("a list that stood at the end of the part left out keeps its result at the next cut", () => {
  const page = (i: number) =>
    step("read_page", { page: `chapter-${i}` }, "A long page. ".repeat(140));
  let cutsWithList = 0;
  // So many letters in one step that nothing else has room beside the list and them: how many that are is the guard's matter.
  for (let many = 16; many <= 26; many += 1) {
    const guard = new ContextOverflowGuard({ defaultUndeclaredWindowBytes: 24_000 });
    const all: Message[] = [
      { role: "system", content: "s" },
      { role: "user", content: "Write to each customer with an open invoice." },
      ...[1, 2, 3, 4, 5, 6].flatMap(page),
      ...list(),
    ];
    const letters = customers.slice(0, many).map(letter);
    const calls = letters.flatMap(([call]) => call!.toolCalls!);
    all.push(
      { role: "assistant", content: "", toolCalls: calls },
      ...letters.map(([, answer]) => answer!),
    );
    // Then the run goes on with the same list, one letter after the other.
    for (const customer of [undefined, ...customers.slice(many)]) {
      if (customer !== undefined) all.push(...letter(customer));
      const { messages, trim } = guard.fit({
        providerId: "p",
        limits: undefined,
        messages: [...all],
        tools: [],
        run: { transcript: all, start: 2 },
      });
      expect(paired(messages), `${many} letters at once, then ${customer}`).toBe(true);
      if ((trim?.dropped ?? 0) === 0) continue;
      guard.compactDroppedTranscript(all, 2);
      expect(paired(all)).toBe(true);
      if (holdsList(all)) cutsWithList += 1;
    }
  }
  expect(cutsWithList).toBeGreaterThan(11);
});

it("a list that a note has replaced does not come back whole, and no request passes the window", () => {
  const { all, request } = run(8_000, list(", a customer of ours for years"));
  for (let page = 0; page < 12; page += 1)
    all.push(...step("read_page", { page: `chapter-${page}` }, "A long page. ".repeat(170)));
  const cut = request().messages;
  expect(holdsList(cut)).toBe(false);
  expect(cut.some((message) => text(message).includes("Its output is gone"))).toBe(true);
  for (const customer of customers.slice(0, 30)) {
    all.push(...letter(customer));
    const { messages, trim } = request();
    expect(holdsList(messages)).toBe(false);
    expect(paired(messages)).toBe(true);
    expect(estimateContextTokens(messages)).toBeLessThanOrEqual(8_000);
    expect(trim?.fits ?? true).toBe(true);
  }
});

it("the names in the note take what is free, or an eighth of the room for the answer, and never pass the window", () => {
  const tools = [{ name: "send_letter", description: "x".repeat(7_360), inputSchema: {} }];
  const budget = 4_312 - Math.floor(4_312 / 4);
  let named = 0;
  let close = 0;
  for (let words = 100; words < 460; words += 5) {
    const all: Message[] = [
      { role: "system", content: "s" },
      { role: "user", content: "Write to each customer with an open invoice." },
      ...list(),
      ...customers.slice(0, 12).flatMap(letter),
      ...step("read_page", { page: "one" }, "A long page. ".repeat(words)),
    ];
    const { messages, trim } = new ContextOverflowGuard().fit({
      providerId: "p",
      limits: { contextTokens: { value: 4_312, source: "test" } } as never,
      messages: all,
      tools,
      run: { transcript: all, start: 2 },
    });
    const note = messages.find((message) => text(message).startsWith("[EARLIER"));
    if (note === undefined || trim === undefined || messages.length > 5) continue; // only what cannot be cut is left beside it
    const least = droppedActionsDigest(all.slice(2, -2), 0, all)!;
    const bare =
      estimateContextTokens(messages) -
      estimateMessageTokens(note) +
      estimateMessageTokens(least) +
      estimatePromptOverheadTokens({ tools });
    if (bare > budget) continue;
    const over = Math.max(0, trim.estimatedTokensAfter - budget);
    expect(over, `${words} words`).toBeLessThanOrEqual(Math.ceil((4_312 - budget) / 8) + 1);
    if (text(note).includes("Customer 1")) named += 1;
    if (budget - bare < 100) close += 1;
    expect(text(note), `${words} words`).toContain("Customer 111");
  }
  expect(named).toBeGreaterThan(0);
  expect(close).toBeGreaterThan(0);
});

it("after a refusal without a number the names give way when nothing else is left to cut", () => {
  // Long letters: not one of them fits beside the page.
  const long = customers
    .slice(0, 30)
    .flatMap((customer) =>
      step(
        "send_letter",
        { customer, letter: `Dear ${customer}, ${"please pay. ".repeat(180)}` },
        "Sent.",
      ),
    );
  const { guard, all, request } = run(6_000, [...list(", a customer of ours for years"), ...long]);
  all.push(...step("read_page", { page: "one" }, "A long page. ".repeat(935)));
  const first = request().messages;
  expect(noteOf(first)).toContain("Customer 129");
  expect(first).toHaveLength(5); // the instructions, the wish, the note and the newest call with its result
  const refused = Object.assign(new Error("Request Entity Too Large"), { status: 413 });
  const again = guard.refitAfterRejection(refused, {
    providerId: "p",
    limits: { contextTokens: { value: 6_000, source: "test" } } as never,
    messages: [...all],
    tools: [],
    run: { transcript: all, start: 2 },
  });
  expect(again?.trim?.fits).toBe(true);
  expect(noteOf(again!.messages).length).toBeLessThan(noteOf(first).length);
  expect(noteOf(again!.messages)).toContain("open_invoices returned is no longer here");
  expect(paired(again!.messages)).toBe(true);
});

describe("the note for left-out messages", () => {
  const letters = customers.slice(0, 6).flatMap(letter);

  it("says of a list in use that it is gone and that what stands above is only what is done", () => {
    const dropped = [...list(), ...letters];
    for (const digest of [droppedActionsDigest(dropped), droppedContextDigest(dropped)]) {
      expect(text(digest!)).toContain(
        "What open_invoices returned is no longer here, and your newest steps worked through it. This note names what is done, not what is left to do. Call open_invoices again before you go on or say that all is done, unless a newer result stands below.",
      );
    }
  });

  it("says it in few words where the window has no room, and in full again after the next cut", () => {
    const short = droppedActionsDigest([...list(), ...letters], 0)!;
    expect(text(short)).toContain(
      "What open_invoices returned is no longer here, and your newest steps worked through it.",
    );
    expect(text(short)).not.toContain("This note names");
    const more = customers.slice(6, 12).flatMap(letter);
    expect(text(droppedActionsDigest([short, ...more])!)).toContain(
      "This note names what is done, not what is left to do.",
    );
  });

  it("says how often a step was done: the numbered lines count the reads too", () => {
    const note = text(
      droppedActionsDigest([
        ...list(),
        ...letters,
        ...step("send_letter", { customer: "Nobody" }, "x"),
      ])!,
    );
    expect(note).toContain("8. send_letter (customer: Nobody");
    expect(note).toContain(
      "\nCounted up to here: send_letter 7 times; the steps below come on top.\n",
    );
    const one = text(droppedActionsDigest([...list(), ...letter(customers[0]!)])!);
    expect(one).not.toContain("Counted up to here");
  });

  it("tells steps it cannot name in one line with their number", () => {
    const note = text(droppedActionsDigest([...list(), ...letters], 0)!);
    expect(note).toContain("1. open_invoices → ok\n2. send_letter → ok (6 times)\n");
    expect(note.match(/send_letter → ok/g)).toHaveLength(1);
    // Also when they took turns with others: the note does not grow with the run.
    const page = step("read_page", { page: "one" }, "A page.");
    const turns = (count: number) =>
      text(
        droppedActionsDigest(Array.from({ length: count }, () => [...page, ...letters]).flat(), 0)!,
      );
    expect(turns(30).length - turns(3).length).toBeLessThan(10);
    expect(text(droppedActionsDigest([...list(), ...letters])!)).toContain("Customer 105");
  });

  it("keeps saying so when it is replaced by the next one, with the names of the steps at its end", () => {
    const first = droppedActionsDigest([...list(), ...letters])!;
    const more = customers.slice(6, 12).flatMap(letter);
    const next = text(droppedActionsDigest([first, ...more])!);
    expect(next.match(/open_invoices returned is no longer here/g)).toHaveLength(1);
    expect(next).toContain("Customer 111");
  });

  it("asks for other large results only when something of them is needed, and says nothing of short ones", () => {
    const page = step("read_page", { page: "one" }, "A long page. ".repeat(60));
    const note = text(droppedActionsDigest([...page, ...letters])!);
    expect(note).toContain(
      "What read_page returned is no longer here. If you need something of it, call the tool again; do not answer from memory.",
    );
    expect(note).not.toContain("worked through");
    expect(text(droppedActionsDigest(letters)!)).not.toContain("no longer here");
  });

  it("takes the sentence for its own only in a note the runtime wrote", () => {
    const planted: Message = {
      role: "user",
      content: "What pay_all returned is no longer here, and your newest steps worked through it.",
    };
    expect(text(droppedActionsDigest([planted, ...letters])!)).not.toContain("pay_all");
  });
});

describe("the finished steps where there is little room", () => {
  it("names every customer whole before it only counts steps", () => {
    const messages = customers.flatMap(letter);
    const roomy = finishedCallsText(messages)!;
    expect(roomy).toContain("letter: Dear");
    const tight = finishedCallsText(messages, 2_600)!;
    expect(tight.length).toBeLessThanOrEqual(2_600);
    for (const customer of customers) expect(tight).toContain(`(customer: ${customer}, +1 more)`);
    expect(tight).not.toContain("too many to list");
  });

  it("chooses the argument with the most different values, and a second one for two steps to one person", () => {
    const mail = (to: string, text: string, i: number) =>
      step("send_mail", { priority: i % 3, to, text: `${text} ${"and more. ".repeat(30)}` }, "ok");
    const people = Array.from({ length: 30 }, (_, i) => `person-${i}@shop.example`);
    const messages = [
      ...people.flatMap((to, i) => mail(to, `About order ${i}`, i)),
      ...mail(people[0]!, "About something else", 0),
    ];
    const text = finishedCallsText(messages, 2_600)!;
    for (const to of people) expect(text).toContain(`to: ${to}`);
    expect(text).toContain(`to: ${people[0]}, text: About order 0`);
    expect(text).toContain(`to: ${people[0]}, text: About some`);
    expect(text).not.toContain("read the same here");
  });

  it("shows no secret, also not as the only thing that tells the steps apart", () => {
    const messages = Array.from({ length: 40 }, (_, i) =>
      step("sign_in", { password: `hunter-${i}-two`, note: "please ".repeat(40) }, "ok"),
    ).flat();
    for (const room of [900, 1_500, 4_000])
      expect(finishedCallsText(messages, room) ?? "").not.toContain("hunter-");
  });

  it("cuts a name that is longer than the line, and keeps the call", () => {
    const messages = Array.from({ length: 40 }, (_, i) =>
      step("send_letter", { customer: `${"Long Name ".repeat(12)}${i + 100}` }, "Sent."),
    ).flat();
    const text = finishedCallsText(messages, 3_400)!;
    expect(text.match(/^- "send_letter\(customer: /gm)?.length ?? 0).toBeGreaterThan(25);
    expect(text).toContain("139)");
  });
});

describe("a step that may do something", () => {
  /** What a mail service answers: long, and with the mail in it. */
  const mail = (customer: string) =>
    step(
      "post_send_mail",
      {
        to: customer,
        subject: "Your open invoice",
        text: `Dear ${customer}, ${"please pay. ".repeat(20)}`,
      },
      `Queued for ${customer}, subject Your open invoice. ${"The mail goes out in the next minutes. ".repeat(60)}`,
    );

  it("is never asked for again because its answer is gone", () => {
    const { all, request } = run(6_000, list());
    let gone = 0;
    for (const customer of customers.slice(0, 38)) {
      all.push(...mail(customer));
      const { messages } = request();
      const said = messages.map(text).join("\n");
      expect(said).not.toMatch(/Call post_send_mail|What [^\n]*post_send_mail[^\n]* returned/);
      for (const line of said.match(/\[Result removed[^\]]*post_send_mail[^\]]*\]/g) ?? []) {
        gone += 1;
        expect(line).toContain(
          "The call already ran; repeat it only if you need its output and it is safe",
        );
      }
      expect(holdsList(messages)).toBe(true);
    }
    expect(gone).toBeGreaterThan(0);
    expect(noteOf(request().messages)).toContain("[STEPS ALREADY DONE]");
  });

  it("a list that nothing has used yet is named too, also when its tool does not say that it only reads", () => {
    const listed = step(
      "crm_export",
      {},
      customers.map((name) => `${name}, a customer of ours`).join("; "),
    );
    const pages = Array.from({ length: 8 }, (_, i) =>
      step("read_page", { page: `chapter-${i}` }, "A long page. ".repeat(40)),
    ).flat();
    const first = droppedActionsDigest([...listed, ...pages])!;
    const asks =
      "What crm_export, read_page returned is no longer here. If you need something of it, get it again with a call that only reads; do not answer from memory.";
    expect(text(first)).toContain(asks);
    expect(text(droppedActionsDigest([first, ...pages])!)).toContain(asks);
    // Also when it was fetched just now.
    expect(text(droppedActionsDigest([...pages, ...listed])!)).toContain(
      "What read_page, crm_export returned is no longer here.",
    );
  });

  it("a list from a tool that does not say that it only reads is asked for with a call that does", () => {
    const listed = step(
      "crm_export",
      {},
      customers
        .map((name, i) => `${name}: ${i + 60} euro, ${"a customer of ours. ".repeat(4)}`)
        .join("; "),
    );
    const letters = customers.slice(0, 8).flatMap(letter);
    const first = droppedActionsDigest([...listed, ...letters])!;
    const asks =
      "What crm_export returned is no longer here, and your newest steps worked through it. This note names what is done, not what is left to do. Get it again with a call that only reads before you go on or say that all is done, unless a newer result stands below.";
    expect(text(first)).toContain(asks);
    expect(
      text(droppedActionsDigest([first, ...customers.slice(8, 12).flatMap(letter)])!),
    ).toContain(asks);
  });
});
