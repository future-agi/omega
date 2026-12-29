import { Text } from "ink";
import { expect, it } from "vitest";
import { laterScreen } from "./later-screen.js";

it("screens that are asked for together begin to load one after another, each in a turn of the event loop of its own, and none waits for another", async () => {
  let turn = 0;
  let counts = true;
  const next = (): void => {
    turn += 1;
    if (counts) setImmediate(next);
  };
  setImmediate(next);
  const at: number[] = [];
  const screens = [1, 2, 3].map((number) =>
    laterScreen(async () => {
      at.push(turn);
      if (number === 2) throw new Error("cannot be loaded now");
      return () => <Text>{number}</Text>;
    }),
  );
  await Promise.all(screens.map(({ load }) => load()));
  counts = false;
  const never = laterScreen(() => new Promise<never>(() => {}));
  void never.load();
  let isThere = false;
  await laterScreen(async () => {
    isThere = true;
    return () => <Text>4</Text>;
  }).load();
  expect(isThere).toBe(true);
  expect(at).toHaveLength(3);
  expect(new Set(at).size).toBe(3);
  expect(at).toEqual([...at].sort((a, b) => a - b));
});
