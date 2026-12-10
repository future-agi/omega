// @vitest-environment jsdom
import { act, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ModalDrawerShell } from "./chunk-frame.js";
import { lazyChunk } from "./lazy-chunk.js";
import { useModalFocus } from "./useModalFocus.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Props = { close: () => void };

function Frame({ title, close }: Props & { title: string }) {
  const root = useRef<HTMLDivElement>(null);
  useModalFocus(root, close, "button");
  return <div ref={root} role="dialog" aria-modal="true" aria-label={title}><button onClick={close}>Close {title}</button></div>;
}

function LoadedDeploy(props: Props) {
  return <Frame title="Deploy loaded" {...props} />;
}

const pressEscape = () => act(async () => {
  document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
});

it.each(["on its own", "under Schedules"])("restores the Deploy opener only when the slot closes (%s)", async (position) => {
  let load!: (view: typeof LoadedDeploy) => void;
  const Deploy = lazyChunk<Props>(() => new Promise((resolve) => { load = resolve; }), {
    label: "Deploy", Shell: (props) => <ModalDrawerShell {...props} title="Deploy" />
  });
  function Page() {
    const [deploy, setDeploy] = useState(false);
    const [schedules, setSchedules] = useState(false);
    return <>
      <button id="open-deploy" onClick={() => setDeploy(true)}>Deploy</button>
      <button id="open-schedules" onClick={() => setSchedules(true)}>Schedules</button>
      {schedules && <Frame title="Schedules" close={() => setSchedules(false)} />}
      {deploy && <Deploy close={() => setDeploy(false)} />}
    </>;
  }
  // jsdom does not lay out the frames or their controls.
  const rects = vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue({ length: 1 } as DOMRectList);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const close = (title: string) => host.querySelector(`[aria-label="${title}"] button`);
  const click = (button: HTMLButtonElement) => act(async () => { button.focus(); button.click(); });
  try {
    await act(async () => { root.render(<Page />); });
    const opener = host.querySelector<HTMLButtonElement>("#open-deploy")!;
    await click(opener);
    const shellClose = close("Deploy")!;
    expect(document.activeElement).toBe(shellClose);
    const focusOpener = vi.fn();
    opener.addEventListener("focus", focusOpener);
    if (position === "under Schedules") {
      await click(host.querySelector<HTMLButtonElement>("#open-schedules")!);
      expect(document.activeElement).toBe(close("Schedules"));
    }

    await act(async () => { load(LoadedDeploy); });
    expect(shellClose.isConnected).toBe(false);
    expect(focusOpener).not.toHaveBeenCalled();
    const loadedClose = close("Deploy loaded")!;
    if (position === "under Schedules") {
      expect(document.activeElement).toBe(close("Schedules"));
      await pressEscape();
      expect(close("Schedules")).toBeNull();
      expect(loadedClose.isConnected).toBe(true);
    }
    expect(document.activeElement).toBe(loadedClose);
    await pressEscape();
    expect(loadedClose.isConnected).toBe(false);
    expect(document.activeElement).toBe(opener);
    expect(focusOpener).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => { root.unmount(); });
    host.remove();
    rects.mockRestore();
  }
});
