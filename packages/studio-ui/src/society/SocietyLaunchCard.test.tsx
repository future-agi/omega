// @vitest-environment jsdom
// The card before a society starts: it never starts one without a limit of tokens, and more than ten agents need their
// number typed again.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SocietyLaunchCard } from "./SocietyLaunchCard.js";
import { checkLaunch, FIRST_DRAFT, tokensText } from "./society-launch.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLElement;
const onStart = vi.fn();
const close = vi.fn();
beforeEach(async () => {
  onStart.mockClear();
  close.mockClear();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () =>
    root.render(<SocietyLaunchCard input={{ topic: "vendors" }} onStart={onStart} close={close} />),
  );
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

const at = (name: string) =>
  host.querySelector<HTMLInputElement>(`[data-testid="society-launch-${name}"]`);
async function type(name: string, value: string) {
  const field = at(name)!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const start = () => act(async () => at("start")!.click());
const problem = () => host.querySelector('[role="alert"]')?.textContent;
const limits = (maxAgents: number, tokens: number) => ({
  studioSocietyLimits: { maxAgents, tokens },
});

describe("the card before a society starts", () => {
  it("shows the input, and starts with ten agents and the default limit on one press", async () => {
    expect(at("input")!.textContent).toContain("vendors");
    expect(document.activeElement).toBe(at("start"));
    await start();
    expect(onStart).toHaveBeenCalledExactlyOnceWith(limits(10, 10_000_000));
  });

  it("does not start without a limit of tokens", async () => {
    for (const value of ["", "0", "many", "-5", "1.5"]) {
      await type("tokens", value);
      await start();
      expect(problem()).toContain("No society starts without a limit");
    }
    expect(onStart).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(at("tokens"));
    await type("tokens", "20,000");
    await start();
    expect(onStart).toHaveBeenCalledExactlyOnceWith(limits(10, 20_000));
  });

  it("asks to type the number of more than ten agents, and raises the default limit with them", async () => {
    expect(at("typed")).toBeNull();
    await type("agents", "50");
    expect(at("tokens")!.value).toBe("50,000,000");
    await start();
    expect(problem()).toBe("Type 50 to allow that many agents.");
    await type("typed", "5");
    await start();
    expect(onStart).not.toHaveBeenCalled();
    await type("typed", "50");
    await start();
    expect(onStart).toHaveBeenCalledExactlyOnceWith(limits(50, 50_000_000));
  });

  it("takes no old yes for another number, and keeps a limit that was typed", async () => {
    await type("tokens", "7000");
    await type("agents", "50");
    await type("typed", "50");
    await type("agents", "60");
    expect(at("tokens")!.value).toBe("7000");
    await start();
    expect(problem()).toBe("Type 60 to allow that many agents.");
    expect(onStart).not.toHaveBeenCalled();
  });

  it("starts nothing when it is closed", async () => {
    await act(async () => {
      at("start")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(close).toHaveBeenCalled();
    expect(onStart).not.toHaveBeenCalled();
  });
});

it("a number of agents that is none is refused before the limit is looked at", () => {
  expect(checkLaunch({ ...FIRST_DRAFT, agents: "" })).toMatchObject({ ok: false, field: "agents" });
  expect(tokensText({ ...FIRST_DRAFT, agents: "" })).toBe("10,000,000");
});
