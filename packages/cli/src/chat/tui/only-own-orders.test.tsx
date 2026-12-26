/** The full-screen chat lets nothing through to the terminal but its own colours and links, whatever text it draws. */
import { Text } from "ink";
import { render } from "ink-testing-library";
import { describe, expect, it } from "vitest";
import { osc8Link } from "./markdown-format.js";

const ESC = "\u001b";
const NAMES = [
  "a\u009d52;c;aGFjaw==\u009cb", // the order for the clipboard in its one-letter form
  `a${ESC}]52;c;aGFjaw==\u0007b`, // the same with ESC
  "a\u009b31mb",
  "a\u0090q\u009cb",
  "a\u0085b",
  "a\u007fb",
  "a\u202egnp.b",
  "a\u2066b\u2069",
  // A link of Omega's own kind with another order in it: a terminal ends the link there.
  `a${ESC}]8;;x${ESC}]52;c;aGFjaw==\u0007b`,
  `a${ESC}]8;;x\u009d52;c;aGFjaw==\u0007b`,
  `a${ESC}]8;id=\u009d52;c;aGFjaw==\u0007b`,
  `a${ESC}]8;;x\u009d0;evil\u0007b`,
  `a${ESC}]8;;x\u009b2Jb\u0007`,
  `a${ESC}]8;;x\u0018\u009b2J\u0007`,
  `a${ESC}]8;;x\nnow\u0007`,
  `a${ESC}]8;${ESC}\\`,
];
/** Whatever a terminal obeys, but for the colours and links that Omega writes. */
const ORDERS =
  /[\u0000-\u0009\u000b-\u001a\u001c-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]|\u001b(?!\[[\d;:]*m)/u;

describe("what the chat draws", () => {
  it.each(NAMES)("%j gives no order", (name) => {
    const { lastFrame } = render(<Text color="red">{`see ${name} now`}</Text>);
    expect(lastFrame()).toContain("see a");
    expect(lastFrame()).not.toMatch(ORDERS);
  });

  it("the links and colours of Omega itself stay", () => {
    const link = osc8Link("the page", "https://example.com/a");
    const { lastFrame } = render(<Text>{`${ESC}[31mred${ESC}[39m ${link}`}</Text>);
    expect(lastFrame()).toContain(`${ESC}]8;;https://example.com/a`);
    expect(lastFrame()).toContain(`${ESC}[31mred`);
  });
});
