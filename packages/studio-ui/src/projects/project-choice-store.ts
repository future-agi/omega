// The project chosen beside Run, kept per entry in this browser's storage (a per-viewer convenience, like the assistant and model choices).
// "Start a run in this project" on the Projects page sets one choice for every agent at once. Choices are kept per account (the server's
// origin and the caller, connection/account.ts): another account in this browser does not read them, a sign-out drops them, and a name the
// caller's project list does not hold is dropped, with every other choice of the account naming it, when that list is read; a project deleted on
// the Projects page drops every choice naming it. A choice kept before choices were kept per account is not read.

import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { activeAccount, onAccountChange } from "../connection/account.js";
import { useOptionalConnection } from "../connection/ConnectionProvider.js";
import { useProjectNames } from "./use-project-names.js";

const listeners = new Set<() => void>();
const PREFIX = "omega-studio-project:";
const scoped = () => `${PREFIX}@${activeAccount()}:`;
const KEY = (entryId: string) => `${scoped()}${entryId}`;

/** Choices held in memory, used when storage cannot be read or written; they belong to the account that made them. */
const memory = new Map<string, string>();

/** The project "Start a run in this project" chose for every agent that has no choice of its own. */
const NEXT = "*";

const notify = () => { for (const listener of [...listeners]) listener(); };

onAccountChange((signedOut) => {
  memory.clear();
  if (signedOut) {
    try {
      const kept: string[] = [];
      for (let index = 0; index < window.localStorage.length; index++) {
        const key = window.localStorage.key(index);
        if (key !== null && key.startsWith(PREFIX)) kept.push(key);
      }
      for (const key of kept) window.localStorage.removeItem(key);
    } catch { /* storage is unavailable: nothing is kept there */ }
  }
  notify();
});

export function readKeptProject(entryId: string): string {
  try {
    const stored = window.localStorage.getItem(KEY(entryId));
    if (stored !== null) return stored;
    if (!memory.has(entryId)) {
      const next = window.localStorage.getItem(KEY(NEXT));
      if (next !== null) return next;
    }
  } catch { /* storage is unavailable: use the memory copy */ }
  return memory.get(entryId) ?? memory.get(NEXT) ?? "";
}

export function keepProject(entryId: string, name: string): void {
  try {
    // "No project" is kept as an empty choice when a next-run project is set, so it is not read as that project.
    if (name === "" && window.localStorage.getItem(KEY(NEXT)) === null) window.localStorage.removeItem(KEY(entryId));
    else window.localStorage.setItem(KEY(entryId), name);
    memory.delete(entryId);
  } catch {
    // Storage is unavailable: keep the choice in memory for this page.
    if (name === "" && !memory.has(NEXT)) memory.delete(entryId); else memory.set(entryId, name);
  }
  notify();
}

/** Chooses `name` as the project of the next run of every agent, in this browser: the choices each agent kept before give way to it. */
export function keepProjectForNextRuns(name: string): void {
  try {
    const kept: string[] = [];
    for (let index = 0; index < window.localStorage.length; index++) {
      const key = window.localStorage.key(index);
      if (key !== null && key.startsWith(scoped())) kept.push(key);
    }
    for (const key of kept) window.localStorage.removeItem(key);
    window.localStorage.setItem(KEY(NEXT), name);
    memory.clear();
  } catch {
    // Storage is unavailable: keep the choice in memory for this page.
    memory.clear();
    memory.set(NEXT, name);
  }
  notify();
}

/**
 * Drops every choice of the account (each agent's and the next-run one) whose name `gone` holds; a "No project" choice is dropped with the
 * next-run choice it stands against. `account` is the account the names were read under: another account's choices are not touched.
 */
function dropKept(gone: (name: string) => boolean, account: string): void {
  if (account !== activeAccount()) return;
  let changed = false;
  try {
    const kept: [string, string][] = [];
    for (let index = 0; index < window.localStorage.length; index++) {
      const key = window.localStorage.key(index);
      const value = key !== null && key.startsWith(scoped()) ? window.localStorage.getItem(key) : null;
      if (key !== null && value !== null) kept.push([key, value]);
    }
    const next = kept.find(([key]) => key === KEY(NEXT))?.[1];
    const nextStays = next !== undefined && !gone(next);
    for (const [key, value] of kept) {
      if (value === "" ? nextStays : !gone(value)) continue;
      window.localStorage.removeItem(key);
      changed = true;
    }
  } catch { /* storage is unavailable: nothing is kept there */ }
  const next = memory.get(NEXT);
  const nextStays = next !== undefined && !gone(next);
  for (const [entryId, value] of [...memory]) {
    if (value === "" ? nextStays : !gone(value)) continue;
    memory.delete(entryId);
    changed = true;
  }
  if (changed) notify();
}

/** Drops every kept choice of the account that names `project` (by name or id), as when it is deleted. */
export function dropKeptProject(project: { readonly id: string; readonly name: string }, account: string = activeAccount()): void {
  dropKept((name) => name === project.name || name === project.id, account);
}

/** Drops every kept choice of the account that names none of `live`, the caller's project names as read under `account`. */
export function dropKeptProjectsNotIn(live: readonly string[], account: string = activeAccount()): void {
  const names = new Set(live);
  dropKept((name) => !names.has(name), account);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** The kept project of an agent as one value shared by the chat bar and the run bar: a change in either shows in both. */
export function useKeptProject(entryId: string): readonly [string, (name: string) => void] {
  const kept = useSyncExternalStore(subscribe, () => readKeptProject(entryId), () => "");
  const { names } = useProjectNames();
  // Once the caller's projects are read, a kept name they do not hold is not used, and every choice of the account naming one is dropped.
  const stale = kept !== "" && names !== undefined && !names.includes(kept);
  useEffect(() => { if (names !== undefined) dropKeptProjectsNotIn(names); }, [names]);
  const set = useCallback((next: string) => keepProject(entryId, next), [entryId]);
  return [stale ? "" : kept, set];
}

/**
 * The project a chat's next messages go to. An open conversation follows its own project: the one its latest run was recorded in, read once
 * when it opens (past runs keep theirs). A new conversation, or one whose run could not be read, uses the kept choice. A choice made in the
 * chat is kept too, for new conversations.
 */
export function useChatProject(entryId: string, threadId: string | undefined, latestRun: string | undefined): readonly [string, (name: string) => void] {
  const [kept, keep] = useKeptProject(entryId);
  const value = useOptionalConnection();
  const connection = value?.connection, ready = value?.gate.kind === "ready";
  const [own, setOwn] = useState<{ readonly thread: string; readonly name: string | undefined }>();
  const read = own?.thread === threadId;
  useEffect(() => {
    if (threadId === undefined || latestRun === undefined || read || !ready || connection === undefined) return;
    let live = true;
    connection.call(async (api) => {
      const run = await api.getRun(latestRun);
      const item = (await api.listRuns({ traceId: run.traceId, limit: 50 })).runs.find((candidate) => candidate.id === latestRun);
      return item === undefined ? undefined : item.project === null ? "" : (await api.getProject(item.project)).name;
    }).then((name) => { if (live) setOwn({ thread: threadId, name }); }, () => { if (live) setOwn({ thread: threadId, name: undefined }); });
    return () => { live = false; };
  }, [connection, ready, threadId, latestRun, read]);
  const set = useCallback((name: string) => { keep(name); if (threadId !== undefined) setOwn({ thread: threadId, name }); }, [keep, threadId]);
  return [own !== undefined && read && own.name !== undefined ? own.name : kept, set];
}
