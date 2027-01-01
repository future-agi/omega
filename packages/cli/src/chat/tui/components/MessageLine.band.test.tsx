import { afterEach, beforeEach, expect, it, vi } from "vitest";

// Ink writes colours only when the terminal has them, and asks once.
const before = process.env.FORCE_COLOR;
beforeEach(() => {
  process.env.FORCE_COLOR = "3";
  vi.resetModules();
});
afterEach(() => {
  if (before === undefined) delete process.env.FORCE_COLOR;
  else process.env.FORCE_COLOR = before;
});

it("a message of several rows stands on one band: no row is cut, and the fill does not end with the first one", async () => {
  const { render } = await import("ink-testing-library");
  const { defaultTuiTheme } = await import("../theme.js");
  const { MessageLine } = await import("./MessageLine.js");
  const theme = {
    ...defaultTuiTheme,
    messageBand: "#2f3250",
    text: "#eeeeee",
  } as typeof defaultTuiTheme;
  const text =
    "please look at the whole checkout, from the cart to the mail that goes out at the end, and tell me in which order you would change it";
  const rows = (
    render(
      <MessageLine theme={theme} columns={60} message={{ id: "u1", role: "user", text }} />,
    ).lastFrame() ?? ""
  )
    .split("\n")
    .filter((row) => row !== "");
  const plain = rows.map((row) => row.replace(/\x1b\[[\d;]*m/gu, ""));
  expect(plain.map((row) => row.trimEnd())).toEqual([
    " ❯ please look at the whole checkout, from the cart to",
    "   the mail that goes out at the end, and tell me in",
    "   which order you would change it",
  ]);
  // The fill of the band is open where each row begins, and nothing but the end of the row closes it for good.
  for (const row of rows) {
    const bare = row
      .split(/\x1b\[48;2;\d+;\d+;\d+m/u)
      .slice(1)
      .map((part) => part.split("\x1b[49m")[0]!.replace(/\x1b\[[\d;]*m/gu, ""))
      .join("");
    expect(bare).toHaveLength(60);
  }
}, 60_000); // the first import of all of it can take long
