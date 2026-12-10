// The names of the caller's tracing projects, read when the connection is ready. Beside a page with no connection there is nothing to list.
// Names belong to the account they were read under (connection/account.ts): a new key on a ready page changes the account without a new
// epoch, so the names read before it are not returned, and the list is read again under the new account.

import { useEffect, useState, useSyncExternalStore } from "react";
import { activeAccount, onAccountChange } from "../connection/account.js";
import { useOptionalConnection } from "../connection/ConnectionProvider.js";
import { problemWords } from "./project-words.js";
import { readAllProjects } from "./read-projects.js";

export function useProjectNames(): { readonly names: readonly string[] | undefined; readonly problem: string | undefined } {
  const value = useOptionalConnection();
  const connection = value?.connection, epoch = value?.epoch, ready = value?.gate.kind === "ready";
  const account = useSyncExternalStore(onAccountChange, activeAccount, activeAccount);
  const [read, setRead] = useState<{ readonly account: string; readonly names: readonly string[] }>();
  const [problem, setProblem] = useState<string>();
  useEffect(() => {
    if (!ready || connection === undefined) return;
    let live = true;
    connection.call((api) => readAllProjects(api)).then(
      (projects) => { if (live) { setRead({ account, names: projects.map((project) => project.name) }); setProblem(undefined); } },
      (error: unknown) => { if (live) setProblem(`Couldn't read the projects: ${problemWords(error)}`); }
    );
    return () => { live = false; };
  }, [connection, epoch, ready, account]);
  // Undefined until a read made under the current account finishes, so a kept choice is not judged by another account's list.
  return { names: read !== undefined && read.account === account ? read.names : undefined, problem };
}
