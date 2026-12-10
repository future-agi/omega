// The composer's message box keeps its words in the box (useMessageBox): what it shows is what is read and sent; words
// written while it is not drawn are put in when it is; removing it keeps what it held. The e2e (u2-turn-ends "kept")
// checks the same in three browsers, with a re-render that once wrote an older message over the box.
import { describe, expect, it } from "vitest";
import { messageBox, type MessageElement } from "./useMessageBox.js";

const element = (value = ""): MessageElement => ({ value });

describe("the message box", () => {
  it("reads what the box shows, typed or written", () => {
    const box = messageBox();
    const drawn = element();
    box.ref(drawn);
    drawn.value = "typed by a person";
    expect(box.read()).toBe("typed by a person");
    box.write("");
    expect(drawn.value).toBe("");
    expect(box.read()).toBe("");
  });

  it("words written while it is not drawn are put in when it is; removing it keeps what it held", () => {
    const box = messageBox();
    box.write("recalled while in JSON mode");
    expect(box.read()).toBe("recalled while in JSON mode");
    const drawn = element();
    box.ref(drawn);
    expect(drawn.value).toBe("recalled while in JSON mode");
    drawn.value = "edited";
    box.ref(null);
    expect(box.read()).toBe("edited");
    const again = element();
    box.ref(again);
    expect(again.value).toBe("edited");
  });

  it("drawing it again with the words already there writes nothing", () => {
    const box = messageBox();
    let writes = 0;
    const drawn = { get value() { return "same"; }, set value(_next: string) { writes += 1; } };
    box.write("same");
    box.ref(drawn);
    box.write("same");
    expect(writes).toBe(0);
  });
});
