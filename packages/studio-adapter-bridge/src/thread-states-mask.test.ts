// What a LangGraph client reads of a thread's state: secrets go out of its texts, and what is no text stays what it is.
import { expect, it } from "vitest";
import { bridgeApp } from "./events.js";

it("hides a secret in the texts of a state and never replaces true, a number or null", async () => {
  const states = [
    {
      values: {
        approved: true,
        denied: false,
        pin: 4815,
        rows: 48150,
        empty: null,
        said: "the pin is 4815, true",
      },
      tasks: [{ interrupts: [{ value: { sure: true, note: "swordfish" } }] }],
    },
  ];
  const app = bridgeApp(
    {
      entry: {
        id: "desk",
        framework: "langgraph",
        state: "native",
        checkpointReplay: "idle-root-sdk-v1",
      },
      client: { threadStates: async () => ({ status: "ok", states }) },
      hidden: ["4815", "swordfish", "abc"],
    } as unknown as Parameters<typeof bridgeApp>[0],
    {} as Parameters<typeof bridgeApp>[1],
  );
  expect(await app.readBridgeThreadStates("t", 1)).toEqual({
    status: "ok",
    states: [
      {
        values: {
          approved: true,
          denied: false,
          pin: 4815,
          rows: 48150,
          empty: null,
          said: "the pin is [redacted], true",
        },
        tasks: [{ interrupts: [{ value: { sure: true, note: "[redacted]" } }] }],
      },
    ],
  });
});
