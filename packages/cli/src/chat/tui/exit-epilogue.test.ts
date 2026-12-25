import { describe, expect, it } from "vitest";
import { createTuiExitText, registerTuiExitEpilogue } from "./exit-epilogue.js";

type Save = { readonly now: boolean; readonly done: Promise<boolean> } | undefined;

function exitText(save?: () => Save) {
  const written: string[] = [];
  const controller = save === undefined ? {} : { savedOnExit: save };
  const unregister = registerTuiExitEpilogue(controller, (state) => `text: ${state}`);
  const text = createTuiExitText(controller, (line) => written.push(line));
  text.read();
  unregister(); // the renderer is gone before anything is printed
  return { written, text };
}

describe("the text at the end of a full-screen chat", () => {
  it("says saved only after the last write landed", async () => {
    let land: (saved: boolean) => void = () => {};
    const done = new Promise<boolean>((resolve) => (land = resolve));
    const { written, text } = exitText(() => ({ now: false, done }));
    text.print();
    await Promise.resolve();
    expect(written).toEqual([]);
    land(true);
    await done;
    text.flush();
    expect(written).toEqual(["text: saved"]);
  });

  it("says that it failed when the write failed, and when the process ends before it is known", async () => {
    const failed = exitText(() => ({ now: false, done: Promise.resolve(false) }));
    failed.text.print();
    await Promise.resolve();
    expect(failed.written).toEqual(["text: failed"]);

    const cut = exitText(() => ({ now: false, done: new Promise(() => {}) }));
    cut.text.print();
    cut.text.flush();
    expect(cut.written).toEqual(["text: failed"]);
  });

  it("is still printed when the process ends at once after a turn that was saved before", () => {
    const { written, text } = exitText(() => ({ now: true, done: new Promise(() => {}) }));
    text.print();
    text.flush();
    expect(written).toEqual(["text: saved"]);
  });

  it("claims nothing for a chat without a turn, and keeps the old text for a host that cannot tell", () => {
    const empty = exitText(() => undefined);
    empty.text.print();
    expect(empty.written).toEqual(["text: no-turn"]);
    const old = exitText();
    old.text.print();
    expect(old.written).toEqual(["text: saved"]);
  });
});
