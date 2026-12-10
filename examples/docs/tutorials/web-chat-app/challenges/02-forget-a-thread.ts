// Challenge 2 of "Build a web chat app": DELETE /threads/:id erases a stored conversation, so a
// customer can ask the shop to forget it. The page's New chat button can call it first.
import { DatabaseSync } from "node:sqlite";
import { openThreads } from "../03-keep-threads.ts";
import type { Handler } from "../server.ts";

export function openForgettingThreads(file: string) {
  const threads = openThreads(file);
  const db = new DatabaseSync(file);
  const remove = db.prepare("DELETE FROM threads WHERE id = ?");
  return {
    ...threads,
    forget: (threadId: string) => Number(remove.run(threadId).changes) > 0, // (1)
    close() {
      db.close();
      threads.close();
    }
  };
}

export function forgetRoute(threads: { forget(threadId: string): boolean }): Handler {
  return (_req, res, [threadId]) => {
    res.writeHead(threads.forget(threadId!) ? 204 : 404).end(); // (2)
  };
}
