// @vitest-environment jsdom
// A run's record that is opened from inside a sheet: it has the keyboard, and gives it back to the button in that sheet.
import { act, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useModalFocus } from "../app/useModalFocus.js";
import { AuditDrawer } from "./AuditDrawer.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const session = vi.hoisted(() => ({
  epoch: 0,
  gate: { kind: "ready" },
  connection: {
    info: {},
    api: {},
    subscribeIdentity: () => () => undefined,
    call: () => new Promise(() => undefined),
  },
}));
vi.mock("../connection/ConnectionProvider.js", async (original) => ({
  ...(await original<typeof import("../connection/ConnectionProvider.js")>()),
  useConnection: () => session,
}));

function Review() {
  const root = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  useModalFocus(root, () => undefined, "#first");
  return (
    <>
      <div ref={root} role="dialog" aria-modal="true" aria-label="Review">
        <button type="button" id="first" onClick={() => setOpen(true)}>
          Open the full run
        </button>
      </div>
      {open && (
        <AuditDrawer
          close={() => setOpen(false)}
          entryId=""
          runId="run_1"
          threadId={undefined}
          run={undefined}
          focus={undefined}
          over
        />
      )}
    </>
  );
}

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockImplementation(function (
    this: HTMLElement,
  ) {
    return { length: this.isConnected ? 1 : 0 } as DOMRectList;
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});
const key = (name: string) =>
  act(async () => {
    document.activeElement!.dispatchEvent(
      new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }),
    );
  });

it("takes the keyboard over the sheet, and Esc closes the record alone", async () => {
  await act(async () => root.render(<Review />));
  const opener = document.activeElement as HTMLElement;
  expect(opener.id).toBe("first");
  await act(async () => opener.click());
  const record = document.querySelector<HTMLElement>('[data-testid="audit-drawer"]')!;
  expect(record.getAttribute("aria-modal")).toBe("true");
  expect(document.activeElement?.getAttribute("data-testid")).toBe("drawer-close");
  await key("Tab");
  expect(record.contains(document.activeElement)).toBe(true);
  await key("Escape");
  expect(document.querySelector('[data-testid="audit-drawer"]')).toBeNull();
  expect(document.querySelector('[aria-label="Review"]')).not.toBeNull();
  expect(document.activeElement).toBe(opener);
});
