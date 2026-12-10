/** In-process, per-sandbox serialization for provider and lifecycle operations. */
export interface ManagedSandboxOperationFence {
  run<T>(id: string, operation: () => Promise<T>): Promise<T>;
}

/**
 * Serialize async operations for one sandbox while allowing unrelated sandboxes to progress.
 * Rejections never poison the queue, and settled keys are removed to keep the map bounded.
 */
export function createManagedSandboxOperationFence(): ManagedSandboxOperationFence {
  const tails = new Map<string, Promise<void>>();

  return {
    async run<T>(id: string, operation: () => Promise<T>): Promise<T> {
      const previous = tails.get(id) ?? Promise.resolve();
      let release!: () => void;
      const turn = new Promise<void>((resolve) => {
        release = resolve;
      });
      const tail = previous.then(
        () => turn,
        () => turn
      );
      tails.set(id, tail);

      await previous.catch(() => undefined);
      try {
        return await operation();
      } finally {
        release();
        if (tails.get(id) === tail) {
          tails.delete(id);
        }
      }
    }
  };
}
