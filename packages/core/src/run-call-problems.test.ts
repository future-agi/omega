import { describe, expect, it } from "vitest";
import { agent, createOmega } from "./framework.js";
import { scriptedModel } from "./testing/scripted-model.js";

const model = () => scriptedModel({ id: "desk-model", turns: ["Answer.", "Answer.", "Answer."] });
const desk = () => agent({ name: "Order support", instructions: "Answer.", model: "desk-model" });
const messageOf = async (run: () => Promise<unknown>): Promise<string> => {
  try {
    await run();
  } catch (error) {
    return (error as Error).message;
  }
  return "no error";
};
describe("calls with an option or an agent in the wrong place", () => {
  it("names the option when the second argument has no run option", async () => {
    const app = createOmega({ providers: [model()], agents: [desk()] });
    const maxTurns = await messageOf(() => app.run("Where is my order?", { maxTurns: 2 } as never));
    expect(maxTurns).toContain(
      'no run option it knows: "maxTurns". Pass it to createOmega, or to runAgent beside "run".',
    );
    expect(maxTurns).not.toContain("Where is my order?");
    expect(await messageOf(() => app.run("order-support", { temprature: 0 } as never))).toContain(
      'no run option it knows: "temprature". Run options are',
    );
    expect(await messageOf(() => app.session().run("Hello", { maxTurns: 2 } as never))).toContain(
      '"maxTurns"',
    );
    expect(await messageOf(() => app.runJson("Hello", { shema: {} } as never))).toContain(
      '"shema"',
    );
  });

  it("says how to write an input that is one part or one chat message", async () => {
    const app = createOmega({ providers: [model()], agents: [desk()] });
    for (const input of [
      { type: "text", text: "Hello" },
      { role: "user", content: "Hello" },
    ]) {
      expect(await messageOf(() => app.run("order-support", input as never))).toContain(
        'An input is text, a list of parts such as [{ type: "text", text: "..." }], or { input: ... }.',
      );
    }
    for (const input of ["Hello", [{ type: "text", text: "Hello" }], { input: "Hello" }] as const) {
      expect((await app.run("order-support", input as never)).content).toBe("Answer.");
    }
  });

  it("never puts a value of the options into the message", async () => {
    const app = createOmega({ providers: [model()], agents: [desk()] });
    expect(
      await messageOf(() => app.run("Hello", { apiKey: "value-that-must-stay-out" } as never)),
    ).not.toContain("value-that-must-stay-out");
  });

  it("gives the id when an agent is called by its name, and keeps the plain text for any other", async () => {
    const app = createOmega({ providers: [model()], agents: [desk()] });
    expect(() => app.getAgent("Order support")).toThrow(
      'Unknown agent: Order support. Did you mean "order-support"? An agent is called by its id, not its name.',
    );
    expect(await messageOf(() => app.run("nobody", "Hello"))).toBe("Unknown agent: nobody");
  });

  it("says where chat messages go", async () => {
    const app = createOmega({ providers: [model()], agents: [desk()] });
    expect(await messageOf(() => app.run([{ role: "user", content: "Hello" }] as never))).toBe(
      "The input is a list of chat messages. Pass the new message as the input and the earlier ones as history: app.run(text, { history: messages }).",
    );
    expect(await messageOf(() => app.run([{ text: "Hello" }] as never))).toContain(
      "An item of the input list has no type.",
    );
    expect(
      await messageOf(() =>
        app.run([{ type: "image", data: "aGk=", mimeType: "image/png" }] as never),
      ),
    ).toBe("Model provider desk-model does not support required modalities: image.");
  });
});
