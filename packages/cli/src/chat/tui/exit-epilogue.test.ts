import { expect, it } from "vitest";
import { createTuiExitLines, registerTuiExitEpilogue } from "./exit-epilogue.js";

function exit() {
  const state = { open: false, line: "saved\n", out: "" };
  const controller = {};
  const unregister = registerTuiExitEpilogue(controller, () => state.line);
  const lines = createTuiExitLines(
    controller,
    (text) => {
      state.out += text;
    },
    () => state.open,
  );
  return { state, lines, unregister };
}

it("prints the lines at once when nothing is left to save, and only once", () => {
  const { state, lines, unregister } = exit();
  lines.hold();
  unregister(); // the renderer stops
  lines.printSettled();
  expect(state.out).toBe("saved\n");
  lines.print();
  expect(state.out).toBe("saved\n");
});

it("says what is true after the last save", () => {
  const { state, lines, unregister } = exit();
  state.open = true;
  state.line = "saved without your last message\n";
  lines.hold();
  unregister();
  lines.printSettled();
  expect(state.out).toBe("");
  state.line = "saved\n"; // there was space again
  lines.print();
  expect(state.out).toBe("saved\n");
});

it("keeps the lines held at a crash when the renderer is gone by the time of the exit", () => {
  const { state, lines, unregister } = exit();
  expect(lines.hold()).toBe("saved\n");
  unregister();
  expect(lines.hold()).toBe("saved\n");
  lines.printSettled();
  lines.print();
  expect(state.out).toBe("saved\n");
});

it("prints nothing for a restart, which holds no lines", () => {
  const { state, lines } = exit();
  lines.printSettled();
  lines.print();
  expect(state.out).toBe("");
});
