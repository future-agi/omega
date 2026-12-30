/**
 * Structured security runtime telemetry bridge for Omega CLI, TUI, and Console sinks.
 */

export type SecurityRuntimeEventType =
  | "security:untrusted_wrapped"
  | "security:intent_verified"
  | "security:intent_flagged"
  | "security:intent_blocked";

export interface SecurityRuntimeTelemetryEvent {
  readonly type: SecurityRuntimeEventType;
  readonly timestamp: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

export type SecurityRuntimeTelemetryListener = (event: SecurityRuntimeTelemetryEvent) => void;

export interface SecurityRuntimeTelemetryBridge {
  emitUntrustedWrapped(payload: {
    readonly source: string;
    readonly contentSha256: string;
    readonly neutralizedCount: number;
  }): void;
  emitIntentVerified(payload: {
    readonly toolName: string;
    readonly decision: "allow" | "flag";
  }): void;
  emitIntentFlagged(payload: {
    readonly toolName: string;
    readonly untrustedOnlyValues: readonly string[];
    readonly reason: string;
  }): void;
  emitIntentBlocked(payload: {
    readonly toolName: string;
    readonly untrustedOnlyValues: readonly string[];
    readonly reason: string;
  }): void;
  subscribe(listener: SecurityRuntimeTelemetryListener): () => void;
  getRecentEvents(): readonly SecurityRuntimeTelemetryEvent[];
}

export function createSecurityRuntimeTelemetryBridge(maxBuffer = 100): SecurityRuntimeTelemetryBridge {
  const listeners = new Set<SecurityRuntimeTelemetryListener>();
  const buffer: SecurityRuntimeTelemetryEvent[] = [];

  function emit(type: SecurityRuntimeEventType, payload: Readonly<Record<string, unknown>>): void {
    const event: SecurityRuntimeTelemetryEvent = {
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
    emitUntrustedWrapped(payload) {
      emit("security:untrusted_wrapped", payload);
    },
    emitIntentVerified(payload) {
      emit("security:intent_verified", payload);
    },
    emitIntentFlagged(payload) {
      emit("security:intent_flagged", payload);
    },
    emitIntentBlocked(payload) {
      emit("security:intent_blocked", payload);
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
