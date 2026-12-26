// Text typed for an agent and not sent: held for that agent and one conversation of it, or a new one; given once.
import { describe, expect, it } from "vitest";
import type { SendIdentity } from "../home/send-identity.js";
import { heldText, holdText, takeText } from "./carried-text.js";

const identity = { label: "Shop" } as SendIdentity;
const entry = { id: "support", label: "Support" };
const said = (text: string) => ({ text, input: text });

describe("text typed for an agent and not sent", () => {
  it("is given once, to the agent and the conversation it was typed for", () => {
    const page = {};
    holdText(page, identity, entry, undefined, said("for a new chat"));
    holdText(page, identity, entry, "t1", said("for the first chat"));
    expect(takeText(page, identity, "checkout", undefined)).toBeUndefined();
    expect(takeText(page, identity, "support", "t2")).toBeUndefined();
    expect(takeText(page, identity, "support", "t1")).toMatchObject(said("for the first chat"));
    expect(takeText(page, identity, "support", undefined)).toMatchObject(said("for a new chat"));
    expect(takeText(page, identity, "support", undefined)).toBeUndefined();
  });

  it("goes to no other connection and no other signed-in user or project", () => {
    const page = {};
    holdText(page, identity, entry, undefined, said("mine"));
    expect(takeText({}, identity, "support", undefined)).toBeUndefined();
    expect(takeText(page, { ...identity }, "support", undefined)).toBeUndefined();
    expect(heldText(page)).toHaveLength(1);
  });

  it("holds the newest text of a conversation in its place, and leaves input that is more than words for a box that shows it", () => {
    const page = {};
    holdText(page, identity, entry, undefined, said("first"));
    holdText(page, identity, { id: "checkout", label: "Checkout" }, undefined, said("other"));
    holdText(page, identity, entry, undefined, { text: "", input: { limit: 5 } });
    expect(heldText(page).map((item) => item.entry.id)).toEqual(["support", "checkout"]);
    expect(takeText(page, identity, "support", undefined, true)).toBeUndefined();
    expect(takeText(page, identity, "support", undefined)?.input).toEqual({ limit: 5 });
    holdText(page, identity, { id: "checkout", label: "Checkout" }, undefined, undefined);
    expect(heldText(page)).toEqual([]);
  });
});
