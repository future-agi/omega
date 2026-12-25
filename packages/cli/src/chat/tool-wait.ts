/**
 * What a tool call of the chat waits for while its own work does not run: Omega looks at files before a command starts, and again
 * after it has ended. The activity line names it once it takes long (`live-activity.ts`).
 */
export interface ToolWait {
  /** In words for the person: "not started yet: ...". */
  readonly what: string;
  readonly since: number;
}

const waits = new Set<ToolWait>();

/** Notes a wait. The returned function ends it. */
export function startToolWait(what: string): () => void {
  const wait: ToolWait = { what, since: Date.now() };
  waits.add(wait);
  return () => {
    waits.delete(wait);
  };
}

export async function whileToolWaits<T>(what: string, work: () => Promise<T>): Promise<T> {
  const end = startToolWait(what);
  try {
    return await work();
  } finally {
    end();
  }
}

/** The wait that has gone on for longest. */
export function oldestToolWait(): ToolWait | undefined {
  return [...waits][0];
}
