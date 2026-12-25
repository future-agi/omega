// The header's caller chip, behind omega serve only: one concern. It says the name the server reports in info (`caller`), whole in
// its title and accessible name and shortened by the stylesheet when the room is short, with one ellipsis: a name the server capped
// drops its marker "…" here (an id-only principal shows its bare id, and its title and accessible name say it has no display
// name); with no caller reported it says "Caller". Its popover (loaded when first opened)
// says who this caller is and what it may do, from the server's answer, and what it was refused on this page, with the server's reasons.
// Escape closes it and gives focus back to the chip; on a phone browser Back closes it too (the popover keeps a history entry while it is
// open). A tap outside closes it as well; when that tap lands on a link, the popover is told so (`toLink`), and it leaves its history
// entry where it is rather than step back over it, so the step back never lands after the link's own navigation and undoes it.
// The page a switched key reloads into says once, in a polite live region, who it is signed in as (KeySwitchedNote.tsx): the region
// is drawn empty on every served page, so the words that fill it later are announced. It is a toast (caller-toast.css): fixed, out of
// the header's row, so the logo, the chip and the ☰ stay where they are; its close button or Escape takes it away.

import { useEffect, useRef, useState, type ComponentProps, type ReactElement } from "react";
import { useOptionalConnection } from "../connection/ConnectionProvider.js";
import { chipTitleWords, chipWords, shortenedByServer } from "../connection/caller-words.js";
import { initials } from "../connection/caller-initials.js";
import { Icon } from "../icons/icons.js";
import { ChunkRetry, chunkLine } from "./chunk-frame.js";
import { importChunk, lazyChunk, type ChunkShellState } from "./lazy-chunk.js";
import "./caller-toast.css";

/** The popover's box while its code loads, and when it did not load: it says so there and tries again, and Escape still closes it. */
function PopoverShell({ failed, retry }: ChunkShellState): ReactElement {
  const box = useRef<HTMLDivElement>(null);
  // Try again leaves the page as it is pressed, so the box keeps the focus until the popover takes it.
  const again = retry && (() => { box.current?.focus(); retry(); });
  return <div className="caller-popover" ref={box} tabIndex={-1}>
    <p role="status">{chunkLine("This panel", "Loading…", failed, retry)}</p>
    <ChunkRetry retry={again} />
  </div>;
}
const CallerPopover = lazyChunk<ComponentProps<typeof import("../connection/CallerPopover.js").CallerPopover>>(
  (retry) => importChunk(retry, "callerpopover", () => import("../connection/CallerPopover.js")).then((found) => found.CallerPopover),
  { label: "Your details", whenShown: true, Shell: PopoverShell });
// It draws nothing itself, so it has nothing to show while its code is on the way or lost.
const KeySwitchedNote = lazyChunk<ComponentProps<typeof import("../connection/KeySwitchedNote.js").KeySwitchedNote>>(
  (retry) => importChunk(retry, "keyswitchednote", () => import("../connection/KeySwitchedNote.js")).then((found) => found.KeySwitchedNote),
  { label: "Signed in", whenShown: true, Shell: () => null });

export function CallerChip(): ReactElement | null {
  const value = useOptionalConnection();
  const [open, setOpen] = useState(false);
  const chip = useRef<HTMLButtonElement>(null);
  const wrap = useRef<HTMLSpanElement>(null);
  const toLink = useRef(false);
  // The live region's words, filled by KeySwitchedNote's chunk after the region is on the page.
  const [said, say] = useState("");
  const served = value?.gate.kind === "ready" && value.gate.info.server?.name === "omega serve";
  // Whether this page loaded after a key switch (key-switched.ts keeps the flag; KeySwitchedNote reads and removes it).
  const [switched] = useState(() => { try { return sessionStorage.getItem("omega.studio.keySwitched") !== null; } catch { return false; } });
  useEffect(() => {
    if (!open) return;
    const away = (event: Event) => {
      if (wrap.current === null || !(event.target instanceof Node) || wrap.current.contains(event.target)) return;
      toLink.current = event.target instanceof Element && event.target.closest("a[href]") !== null;
      setOpen(false);
    };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [open]);
  // Escape anywhere takes the toast away; the key is left to whatever else it is for.
  useEffect(() => {
    if (said === "") return;
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") say(""); };
    document.addEventListener("keydown", escape);
    return () => document.removeEventListener("keydown", escape);
  }, [said]);
  if (!served) return null;
  const caller = value.gate.kind === "ready" ? value.gate.info.caller ?? null : null;
  const close = () => { setOpen(false); chip.current?.focus(); };
  // A person shows their initials, an id-only principal initials from its id (caller-initials.ts); a key keeps the key icon.
  const mark = caller?.kind === "user" ? initials(caller.name, caller.unnamed === true) : "";
  // A name the server cut at its cap ends in its marker "…"; the chip drops it, as the stylesheet cuts the words with its own ellipsis
  // (the title keeps the marker and says the cut in words).
  const words = caller === null ? "Caller" : chipWords(caller).slice(0, shortenedByServer(caller) ? -1 : undefined);
  return (
    <span className="caller" ref={wrap} onKeyDown={(event) => { if (event.key === "Escape" && open) { event.stopPropagation(); close(); } }}>
      <span className={said === "" ? "caller-toast" : "caller-toast caller-toast-shown"} data-testid="caller-switched-toast">
        <span role="status" className="caller-said">{said}</span>
        {said !== "" && <button type="button" className="icon-button caller-toast-close" aria-label="Dismiss" title="Dismiss" onClick={() => say("")}>
          <Icon name="cross" /></button>}
      </span>
      {switched && <KeySwitchedNote caller={caller} open={open} say={say} />}
      <button ref={chip} type="button" className={caller === null ? "caller-chip" : "caller-chip caller-chip-named"} data-testid="caller-chip"
        aria-expanded={open} aria-haspopup="dialog" title={caller === null ? "What this caller may do" : chipTitleWords(caller)}
        aria-label={caller === null ? undefined : chipTitleWords(caller)} onClick={() => { toLink.current = false; setOpen(!open); }}>
        {mark === "" ? <Icon name={caller?.kind === "key" ? "key" : "agent"} className="caller-chip-icon" />
          : <span className="caller-initials" aria-hidden="true" data-testid="caller-initials" data-initials={mark} />}<span className="caller-chip-words">{words}</span>
      </button>
      {open && (
        // The popover runs Sign out once its own history entry is off (CallerPopover's leave), so the reloaded page's Back is the user's.
        <CallerPopover caller={caller} signOut={() => { value.connection.signOut(); window.location.reload(); }} capabilities={value.gate.kind === "ready" ? value.gate.info.capabilities : []}
          close={close} toLink={toLink} />
      )}
    </span>
  );
}
