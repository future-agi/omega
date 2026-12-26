// A part of the page whose code is a file of its own, loaded when the part is first shown. That file can stay away: omega dev
// was restarted in that second, or Studio was updated under the open page and the file has another name now. Then one
// sentence with Reload stands in the part's place, and the rest of the page stays, with what the person was typing.

import {
  type ComponentType,
  type LazyExoticComponent,
  lazy,
  type ReactElement,
  useEffect,
  useRef,
  useState,
} from "react";
import { reloadKeepingText } from "./reload-keeping-text.js";

const AGAIN_MS = 1_000;

/** The page the server gives now names another entry file than the one this page runs: Studio was updated. */
async function updated(): Promise<boolean> {
  const own = document.getElementById("studio-module")?.getAttribute("src");
  if (own == null) return false;
  try {
    const answer = await fetch(location.pathname + location.search, { cache: "no-store" });
    const page = answer.ok ? await answer.text() : "";
    return page.includes('id="studio-module"') && !page.includes(own);
  } catch {
    return false;
  }
}

function LostPart({
  label,
  focus,
}: {
  readonly label: string;
  readonly focus?: true;
}): ReactElement {
  const [isUpdated, setUpdated] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    let shown = true;
    if (focus) button.current?.focus();
    void updated().then((yes) => {
      if (shown && yes) setUpdated(true);
    });
    return () => {
      shown = false;
    };
  }, [focus]);
  return (
    <p className="quiet" role="status" data-testid="part-lost">
      {isUpdated ? "Studio was updated. " : `${label} did not load. `}
      <button
        ref={button}
        type="button"
        className="link-button"
        onClick={reloadKeepingText}
        data-testid="part-reload"
      >
        Reload
      </button>
    </p>
  );
}

/** The sentence of a part that lies over the page, which a person opened: it closes as the part would. */
function LostSheet({
  label,
  close,
}: {
  readonly label: string;
  readonly close?: unknown;
}): ReactElement {
  const [open, setOpen] = useState(true);
  const leave = () => {
    setOpen(false);
    if (typeof close === "function") close();
  };
  if (!open) return <></>;
  return (
    <div className="sheet-backdrop" onClick={leave}>
      <div
        className="sheet"
        role="dialog"
        aria-modal="true"
        aria-label={label}
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          if (event.key !== "Escape") return;
          event.stopPropagation();
          leave();
        }}
      >
        <LostPart label={label} focus />
        <button type="button" className="button" data-variant="secondary" onClick={leave}>
          Close
        </button>
      </div>
    </div>
  );
}

/**
 * React's `lazy` for a part that may not load. `label` names it in the sentence. `load` is tried once more after a second
 * (`again`). `over`: the part lies over the page, as a sheet does.
 */
export function lazyPart<P extends object>(
  label: string,
  load: (again: boolean) => Promise<ComponentType<P>>,
  over = false,
): LazyExoticComponent<ComponentType<P>> {
  const lost = (props: P): ReactElement =>
    over ? (
      <LostSheet
        label={label}
        close={
          Object.hasOwn(props, "close") ? (props as { readonly close?: unknown }).close : undefined
        }
      />
    ) : (
      <LostPart label={label} />
    );
  return lazy(() =>
    load(false)
      .catch(async () => {
        await new Promise((resolve) => setTimeout(resolve, AGAIN_MS));
        return load(true);
      })
      .then(
        (component) => ({ default: component }),
        () => ({ default: lost as ComponentType<P> }),
      ),
  );
}
