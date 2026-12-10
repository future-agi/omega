// @vitest-environment jsdom
// The action offered for a chunk error.
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { DrawerChunkShell, ModalDrawerShell } from "./chunk-frame.js";
import { EvaluatorsShell } from "../evaluators/evaluators-frame.js";
import { KeyedStoreShell } from "../memory/memory-frame.js";
import { RunsShell } from "../runs/runs-frame.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const shells = [
  { name: "Run record", Shell: DrawerChunkShell },
  { name: "Edit state", Shell: ModalDrawerShell },
  { name: "Evaluators", Shell: EvaluatorsShell },
  { name: "Keyed store", Shell: KeyedStoreShell },
  { name: "Runs", Shell: RunsShell }
];

it.each(shells)("offers Try again as the primary action for $name", async ({ name, Shell }) => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const retry = vi.fn();
  try {
    await act(async () => { root.render(<Shell title={name} close={vi.fn()} failed retry={retry} />); });
    expect(host.querySelector('[role="status"]')?.textContent).toBe(`${name} did not load. Try again.`);
    const action = host.querySelector<HTMLButtonElement>('[data-testid="chunk-retry"]');
    expect(action?.textContent).toBe("Try again");
    expect(action?.dataset.variant).toBe("primary");
    await act(async () => { action?.click(); });
    expect(retry).toHaveBeenCalledOnce();
  } finally { act(() => root.unmount()); host.remove(); }
});
