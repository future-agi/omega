// Alt+S in Chat (subagent-keys.ts): one concern. Wherever focus is, the message box too, it opens the shown turn's
// subagents; with no turn shown, the key goes through here (Chat takes it then and says there is nothing to open:
// subagent-chip.tsx ChatSubagents, loaded with the chip).

import { useEffect, useRef } from "react";
import { keysReach } from "../app/modal-stack.js";
import { isSubagentsShortcut } from "./subagent-keys.js";

/** Alt+S, wherever focus is (the message box too), opens the shown turn's subagents; with no turn shown, the key goes through. */
export function useSubagentsShortcut(open: (() => void) | undefined): void {
  const current = useRef(open);
  current.current = open;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const act = current.current;
      if (event.defaultPrevented || act === undefined || !isSubagentsShortcut(event) || !keysReach()) return;
      event.preventDefault();
      act();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
}
