/** What happens to the message box around the question about a key. The keys are made up. */
import { Text } from "ink";
import { afterEach, expect, it, vi } from "vitest";
import { type ComposerDraftController, useComposerDraft } from "./composer-draft.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { useKeyQuestion } from "./use-key-question.js";

const { render, cleanup } = createTrackedInkRenderer();
afterEach(cleanup);

const KEY = `sk-ant-${"api03-"}${"aB3dE5gH7jK9".repeat(7)}9f2c`;
const OTHER = `gsk_${"aB3dE5gH7jK9".repeat(4)}9f2c`;

function open(text = "") {
  const signIn = vi.fn();
  let box!: ComposerDraftController;
  let question!: ReturnType<typeof useKeyQuestion>;
  function Host() {
    box = useComposerDraft({ initialText: text });
    question = useKeyQuestion({ box, canSignIn: () => true, isStored: () => false, signIn });
    return <Text>{question.question?.question ?? "nothing is asked"}</Text>;
  }
  render(<Host />);
  return { signIn, box, asks: question.asks, answer: question.answer };
}
const soon = () => new Promise((resolve) => setTimeout(resolve, 5));

it("takes the message out of the box while it asks, and gives it back with what was typed on", async () => {
  const { box, asks, answer } = open(`use ${KEY}`);
  const send = vi.fn();
  expect(asks(`use ${KEY}`, send)).toBe(true);
  expect(box.read()).toBe("");
  box.replace("and more");
  answer("back");
  await soon();
  expect(box.read()).toBe(`use ${KEY}\nand more`);
  expect(send).not.toHaveBeenCalled();
});

it("sends the message from the box, and the later ones behind it", async () => {
  const { box, asks, answer } = open(`use ${KEY}`);
  const sent: string[] = [];
  asks(`use ${KEY}`, () => sent.push(box.read()));
  expect(asks("the next one", () => sent.push("the next one"))).toBe(true);
  answer("send");
  await soon();
  expect(sent).toEqual([`use ${KEY}`, "the next one"]);
  expect(asks(`${KEY} again`, vi.fn())).toBe(false);
  expect(asks(`${KEY} ${OTHER}`, vi.fn())).toBe(true);
});

it("leaves an unsent message in the box alone when the key was written on a card", async () => {
  const { box, asks, answer } = open("half a mess");
  const send = vi.fn();
  expect(asks(`no, use ${KEY}`, send, true)).toBe(true);
  expect(box.read()).toBe("half a mess");
  box.replace("half a message");
  answer("send");
  await soon();
  expect(send).toHaveBeenCalledOnce();
  expect(box.read()).toBe("half a message");
});

it("asks once about the words of a card, which come as a message and with the answer", async () => {
  const { box, asks, answer } = open();
  const goOn = vi.fn();
  const words = `no, use ${KEY}`;
  asks(words, () => goOn("message"), true);
  asks(words, () => goOn("answer"), true);
  answer("back");
  await soon();
  expect(box.read()).toBe(words);
  expect(goOn).not.toHaveBeenCalled();
  box.clear();
  asks(words, () => goOn("message"), true);
  asks(words, () => goOn("answer"), true);
  answer("send");
  expect(goOn.mock.calls).toEqual([["message"], ["answer"]]);
});

it("gives the words of a card back in front of an unsent message", async () => {
  const { box, asks, answer } = open("half a message");
  asks(`no, use ${KEY}`, vi.fn(), true);
  answer("back");
  await soon();
  expect(box.read()).toBe(`no, use ${KEY}\nhalf a message`);
});

it("signs in with the key, and empties a box that held only the key", async () => {
  const { box, asks, answer, signIn } = open(KEY);
  asks(KEY, vi.fn());
  answer("sign-in");
  await soon();
  expect(signIn).toHaveBeenCalledWith(KEY, "anthropic");
  expect(box.read()).toBe("");
});

it("finds a key behind the short form of a paste", async () => {
  const token = "[pasted 3 lines — sent in full]";
  const { box, asks, answer } = open();
  const draft = {
    text: `why? ${token}`,
    pastes: [{ placeholder: token, payload: `a\n${KEY}\nb` }],
  };
  box.restore(draft);
  expect(asks(draft.text, vi.fn())).toBe(true);
  answer("back");
  await soon();
  expect(box.snapshot()).toMatchObject(draft);
  asks(draft.text, vi.fn());
  answer("sign-in");
  expect(box.snapshot().pastes[0]?.payload).toBe("a\nsk-ant-…9f2c\nb");
});
