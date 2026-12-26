import { readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { defineWorkflow, inputStep, tool, toolStep } from "./framework.js";

/** One file per effect, numbered in the order they came. A number that is taken is an error, so no effect is lost. */
export function noteEffect(folder: string, name: string): void {
  const number = String(readdirSync(folder).length).padStart(3, "0");
  writeFileSync(path.join(folder, `${number}-${name}`), "", { flag: "wx" });
}

/** The names of the noted effects, oldest first. */
export function notedEffects(folder: string): string[] {
  return readdirSync(folder)
    .sort()
    .map((file) => file.slice(4));
}

/** input -> reserve -> charge -> ship, then `extra` when given; `effect` is told of each step as it starts. */
export function orderGraph(effect: (name: string) => void | Promise<void>, extra?: string) {
  const step = (name: string) =>
    toolStep(
      name,
      tool({
        name,
        description: `Order step: ${name}.`,
        inputSchema: { id: "string" },
        execute: async ({ id }: { id: string }) => {
          await effect(name);
          return { id };
        },
      }),
      { arguments: { id: "{{input.id}}" } },
    );
  return defineWorkflow({
    id: "order",
    name: "Order",
    steps: [
      inputStep(),
      step("reserve"),
      step("charge"),
      step("ship"),
      ...(extra === undefined ? [] : [step(extra)]),
    ],
  });
}
