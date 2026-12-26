// The conversations this page created itself: one concern. A first message (from the story's composer, Chat, Home or
// the rail's New conversation) creates its thread and moves the page to it. The server's answer to that create is the
// thread as it is, so the screen (router/useScreen.ts) shows it at once instead of reading it again: the workspace
// stays where it is (same agent, so nothing is mounted again), its first reply is followed from the moment it starts,
// and "Opening the conversation…" never flashes between a send and its turn. The screen's own read of the thread
// replaces this once it is in. Kept for the page's life; a deleted thread is still said to be deleted (screenOf checks
// deletions first).

import type { StudioThread } from "@omega/studio-protocol/client";
import { perPerson } from "../connection/account.js";

const created = perPerson(() => new Map<string, StudioThread>());

/** Keeps a thread this page just created, and returns it. */
export function rememberCreatedThread(thread: StudioThread): StudioThread {
  created().set(thread.id, thread);
  return thread;
}

/** A thread this page created, as the server answered its create; undefined for any other. */
export function createdThread(id: string): StudioThread | undefined {
  return created().get(id);
}
