import type { Message } from "@omega/core";
import { expect, it } from "vitest";
import { registerHeldSecretValues } from "../connect/known-secret-values.js";
import { finishedStepsOf } from "./finished-steps.js";

// A refused key holds for the rest of the process, so this file has one test.
it("only counts the steps of a turn once a held key was refused, and does not throw", () => {
  const mail = (id: string): Message[] => [
    {
      role: "assistant",
      content: "",
      toolCalls: [{ id, name: "send_mail", arguments: { to: "ann@shop.test" } }],
    },
    { role: "tool", name: "send_mail", toolCallId: id, content: "Sent." },
  ];
  expect(finishedStepsOf(mail("a"), () => false)?.rows).toHaveLength(2);
  expect(() => registerHeldSecretValues([42 as unknown as string])).toThrow(TypeError);
  expect(finishedStepsOf([], () => false)).toBeUndefined();
  expect(finishedStepsOf([...mail("a"), ...mail("b")], () => false)).toEqual({
    rows: [],
    older: { send_mail: 2 },
  });
});
