// The boot shell index.html paints inside #root (build/app-bundle.mjs: the 48 px header and the loading status) sits over
// the page until the first view has something to show, so no frame is empty between the two. The page mounts beside it
// (main.tsx), and the first view takes it away in a layout effect: in the same frame as its own first paint.

import { useLayoutEffect } from "react";

export const BOOT_SHELL_SELECTOR = "#root > .studio-boot";

/** Removes the boot shell; nothing happens once it is gone (or where there is no document, as under Node). */
export function releaseBootShell(): void {
  if (typeof document !== "undefined") document.querySelector(BOOT_SHELL_SELECTOR)?.remove();
}

/** Removes the boot shell before the frame where `painted` first holds is drawn. */
export function useBootShellRelease(painted: boolean): void {
  useLayoutEffect(() => {
    if (painted) releaseBootShell();
  }, [painted]);
}
