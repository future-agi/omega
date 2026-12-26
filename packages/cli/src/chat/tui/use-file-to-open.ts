/** The file that the last answer is about, for the first line of the list under Down and for the row at the bottom. */
import path from "node:path";
import { useCallback, useEffect, useRef, useState } from "react";
import type { FileOfChat } from "./answer-files.js";
import type { ChatFiles } from "./file-changes.js";
import { madeToOpen, opensAsItIs, type OpensAlone } from "./made-to-open.js";
import type { TuiMessage } from "./types.js";

export interface FileToOpenSeams {
  readonly messages: readonly Pick<TuiMessage, "role" | "text">[];
  readonly work: ChatFiles;
  readonly isBusy: boolean;
  /** Messages that have ended. */
  readonly settled: number;
}

export interface FileToOpen {
  readonly toOpen: FileOfChat | undefined;
  readonly nameToOpen: string | undefined;
  readonly opensAsItIs: (file: FileOfChat) => boolean;
}

export function useFileToOpen({ messages, work, isBusy, settled }: FileToOpenSeams): FileToOpen {
  const [toOpen, setToOpen] = useState<FileOfChat | undefined>(undefined);
  const latest = useRef(messages);
  latest.current = messages;
  const opensAlone = useRef<OpensAlone | undefined>(undefined);
  useEffect(() => {
    setToOpen(undefined);
    if (isBusy || settled === 0) return;
    let isNow = true;
    // The chat itself has loaded it by now; the first screen does without it.
    void import("../made-pages.js").then(
      (pages) => {
        opensAlone.current = pages.opensAlone;
        if (isNow) setToOpen(madeToOpen(latest.current, work.last, pages.opensAlone));
      },
      () => undefined,
    );
    return () => {
      isNow = false;
    };
  }, [isBusy, settled, work]);
  return {
    toOpen,
    nameToOpen: toOpen === undefined ? undefined : path.basename(toOpen.path),
    opensAsItIs: useCallback((file: FileOfChat) => opensAsItIs(file, opensAlone.current), []),
  };
}
