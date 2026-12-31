// What the page opens for itself (one concern): a review queue, the chooser that adds runs to one, and a run's record, asked
// for where no page of a run is open (Home, Runs, a tracing project) or from inside a sheet that has to stay as it is
// (interrupts/drawer-events.ts). The record stands over a sheet that is open here, and closing it leaves the sheet. Going to
// another page closes both. Each loads when it is first opened.

import { useEffect, useState, type ReactElement } from "react";
import { addToQueueDrawer, reviewDrawer } from "../annotation-queues/registrations.js";
import { onPageDrawer, type DrawerRequest } from "../interrupts/drawer-events.js";
import { auditDrawer } from "../receipts/audit-menu.js";

const SHEETS = [reviewDrawer, addToQueueDrawer];

interface Asked {
  readonly request: DrawerRequest;
  /** Asked for again, it opens anew. */
  readonly nth: number;
}
const next = (request: DrawerRequest) => (now: Asked | undefined) => ({
  request,
  nth: (now?.nth ?? 0) + 1,
});

export function PageDrawers(): ReactElement {
  const [sheet, setSheet] = useState<Asked>();
  const [record, setRecord] = useState<Asked>();
  useEffect(() => {
    if (typeof window === "undefined") return;
    const page = window;
    const leave = () => {
      setSheet(undefined);
      setRecord(undefined);
    };
    const stop = onPageDrawer((request) => {
      if (request.drawer === auditDrawer.id) setRecord(next(request));
      else if (SHEETS.some((drawer) => drawer.id === request.drawer)) setSheet(next(request));
    });
    page.addEventListener("hashchange", leave);
    return () => {
      stop();
      page.removeEventListener("hashchange", leave);
    };
  }, []);
  const Sheet = SHEETS.find((drawer) => drawer.id === sheet?.request.drawer)?.Drawer;
  const props = ({ runId, threadId, focus }: DrawerRequest) => ({
    entryId: "",
    runId,
    threadId: threadId ?? undefined,
    run: undefined,
    focus,
    over: true,
  });
  return (
    <>
      {sheet !== undefined && Sheet !== undefined && (
        <Sheet
          key={`sheet-${sheet.nth}`}
          {...props(sheet.request)}
          close={() => setSheet(undefined)}
        />
      )}
      {record !== undefined && (
        <auditDrawer.Drawer
          key={`record-${record.nth}`}
          {...props(record.request)}
          close={() => setRecord(undefined)}
        />
      )}
    </>
  );
}
