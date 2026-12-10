/** Serialize a handler's approval commit and resume reservation/read for each checkpoint. */
export class GraphCheckpointOperations {
  private readonly pending = new Map<string, Promise<void>>();

  async run<T>(checkpointId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.pending.get(checkpointId);
    let release!: () => void;
    // The tail always resolves, even when an operation fails. Register it before yielding so every
    // caller for this checkpoint joins the same queue; unrelated checkpoints have their own queue.
    const current = new Promise<void>((resolve) => { release = resolve; });
    this.pending.set(checkpointId, current);
    await previous;
    try {
      return await operation();
    } finally {
      if (this.pending.get(checkpointId) === current) this.pending.delete(checkpointId);
      release();
    }
  }
}
