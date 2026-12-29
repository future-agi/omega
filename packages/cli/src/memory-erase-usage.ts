/** The usage line of `omega memory erase`, in its own import-free module so the help and the inventory read it without loading the command. */
export const MEMORY_ERASE_USAGE = `omega memory erase [--user <id>] [--workspace-id <id>] [--sessions a,b] [--org-id <org>] [--store .omega/memory.json] [--receipt-dir .omega/erase-receipts] [--reason "..."] [--requested-by who] [--blocks] [--transcripts] [--yes] [--session-store .omega/chat-sessions.json] [--dry-run] [--verbose] [--verify-receipts] [--json]`;
/** The help note under the usage line: what each selector matches. */
export const MEMORY_ERASE_HELP_NOTE = `      Erases every matching record as one request, one receipt per record; exit 3 when a receipt reads verified=false, or when a file of past turns or scheduled tasks could not be read or changed.
      The selectors add up: --workspace-id <project> with --sessions a takes everything of the project. At a terminal Omega then asks first; --yes does not ask.
      --user matches ownerId only: everything of an omega chat project is --workspace-id <project> (with --store .omega/chat-memory.json).
      --user also erases the local records of that user's past chat turns, unless --org-id is given. Those of a chat with a --memory-store of its own are beside that file: name it with --store.
      --blocks also erases the memory blocks the user owns or the workspace holds, one receipt per block.
      --transcripts also erases the saved omega chat sessions of the user (--user), the chat project (--workspace-id) or the named sessions, one receipt per session, with the records of their past turns. With --user, the user's scheduled tasks go too.
      A remembered fact also takes the local records of the project's past turns that have it in their words, unless --org-id is given.
      The original PDF, image or recording of an ingest goes with the last memory that uses it; exit 3 when one is kept, with the reason.
      --verify-receipts re-checks every receipt in --receipt-dir against --store and erases nothing; exit 3 when one fails.`;
