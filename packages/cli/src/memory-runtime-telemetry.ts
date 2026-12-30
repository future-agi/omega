/**
 * Structured memory runtime telemetry bridge for Omega CLI, TUI, and Console sinks.
 */

export type MemoryRuntimeEventType =
  | "memory:distilled"
  | "memory:compact_retrieved"
  | "memory:media_inspected";

export interface MemoryRuntimeTelemetryEvent {
  readonly type: MemoryRuntimeEventType;
  readonly timestamp: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

export type MemoryRuntimeTelemetryListener = (event: MemoryRuntimeTelemetryEvent) => void;

export interface MemoryRuntimeTelemetryBridge {
  emitDistilled(payload: {
    readonly episodeId: string;
    readonly originalStepCount: number;
    readonly stateNodeCount: number;
    readonly learningCount: number;
    readonly compressionRatio: number;
  }): void;
  emitCompactRetrieved(payload: {
    readonly query: string;
    readonly charCount: number;
    readonly stateNodeCount: number;
    readonly learningCount: number;
  }): void;
  emitMediaInspected(payload: {
    readonly attachmentId: string;
    readonly kind: string;
    readonly summaryLength: number;
  }): void;
  subscribe(listener: MemoryRuntimeTelemetryListener): () => void;
  getRecentEvents(): readonly MemoryRuntimeTelemetryEvent[];
}

export function createMemoryRuntimeTelemetryBridge(maxBuffer = 100): MemoryRuntimeTelemetryBridge {
  const listeners = new Set<MemoryRuntimeTelemetryListener>();
  const buffer: MemoryRuntimeTelemetryEvent[] = [];

  function emit(type: MemoryRuntimeEventType, payload: Readonly<Record<string, unknown>>): void {
    const event: MemoryRuntimeTelemetryEvent = {
      type,
      timestamp: new Date().toISOString(),
      payload,
    };
    buffer.push(event);
    if (buffer.length > maxBuffer) {
      buffer.shift();
    }
    for (const listener of listeners) {
      listener(event);
    }
  }

  return {
    emitDistilled(payload) {
      emit("memory:distilled", payload);
    },
    emitCompactRetrieved(payload) {
      emit("memory:compact_retrieved", payload);
    },
    emitMediaInspected(payload) {
      emit("memory:media_inspected", payload);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getRecentEvents() {
      return [...buffer];
    },
  };
}
