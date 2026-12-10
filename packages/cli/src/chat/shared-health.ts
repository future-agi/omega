export const OMEGA_CHAT_SHARED_HEALTH_REF_PROTOCOL = "omega-chat-health-ref/v0";

export interface ChatSharedHealthRefInput {
  readonly protocol: string;
  readonly healthId: string;
  readonly status?: string;
  readonly session?: {
    readonly id: string;
    readonly project: string;
  };
  readonly context?: {
    readonly turns: number;
    readonly historyMessages: number;
  };
  readonly cost?: {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly priced: boolean;
    readonly usd?: number;
  };
  readonly tools?: {
    readonly total: number;
    readonly mcp: number;
    readonly mcpConfigured: number;
    readonly mcpWarnings: number;
  };
  readonly backgroundTasks?: {
    readonly running: number;
    readonly done: number;
    readonly failed: number;
    readonly stale: number;
    readonly cancelled: number;
    readonly total: number;
  };
  readonly realtime?: {
    readonly serverSource: string;
    readonly activeRealtimeSessions?: number;
    readonly notificationReceiptStatus?: string;
    readonly liveProbeCommand: string;
  };
}

export interface ChatSharedHealthRef {
  readonly protocol: typeof OMEGA_CHAT_SHARED_HEALTH_REF_PROTOCOL;
  readonly sourceProtocol: string;
  readonly healthId: string;
  readonly status?: string;
  readonly session?: {
    readonly id: string;
    readonly project: string;
  };
  readonly context?: {
    readonly turns: number;
    readonly historyMessages: number;
  };
  readonly cost?: {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly priced: boolean;
    readonly usd?: number;
  };
  readonly tools?: {
    readonly total: number;
    readonly mcp: number;
    readonly mcpConfigured: number;
    readonly mcpWarnings: number;
  };
  readonly backgroundTasks?: {
    readonly running: number;
    readonly done: number;
    readonly failed: number;
    readonly stale: number;
    readonly cancelled: number;
    readonly total: number;
  };
  readonly realtime?: {
    readonly serverSource: string;
    readonly activeRealtimeSessions?: number;
    readonly notificationReceiptStatus?: string;
    readonly liveProbeCommand: string;
  };
}

export function buildChatSharedHealthRef(health: ChatSharedHealthRefInput): ChatSharedHealthRef {
  return {
    protocol: OMEGA_CHAT_SHARED_HEALTH_REF_PROTOCOL,
    sourceProtocol: health.protocol,
    healthId: health.healthId,
    ...(health.status !== undefined ? { status: health.status } : {}),
    ...(health.session !== undefined ? {
      session: {
        id: health.session.id,
        project: health.session.project
      }
    } : {}),
    ...(health.context !== undefined ? {
      context: {
        turns: health.context.turns,
        historyMessages: health.context.historyMessages
      }
    } : {}),
    ...(health.cost !== undefined ? {
      cost: {
        inputTokens: health.cost.inputTokens,
        outputTokens: health.cost.outputTokens,
        priced: health.cost.priced,
        ...(health.cost.usd !== undefined ? { usd: health.cost.usd } : {})
      }
    } : {}),
    ...(health.tools !== undefined ? {
      tools: {
        total: health.tools.total,
        mcp: health.tools.mcp,
        mcpConfigured: health.tools.mcpConfigured,
        mcpWarnings: health.tools.mcpWarnings
      }
    } : {}),
    ...(health.backgroundTasks !== undefined ? {
      backgroundTasks: {
        running: health.backgroundTasks.running,
        done: health.backgroundTasks.done,
        failed: health.backgroundTasks.failed,
        stale: health.backgroundTasks.stale,
        cancelled: health.backgroundTasks.cancelled,
        total: health.backgroundTasks.total
      }
    } : {}),
    ...(health.realtime !== undefined ? {
      realtime: {
        serverSource: health.realtime.serverSource,
        ...(health.realtime.activeRealtimeSessions !== undefined ? { activeRealtimeSessions: health.realtime.activeRealtimeSessions } : {}),
        ...(health.realtime.notificationReceiptStatus !== undefined ? { notificationReceiptStatus: health.realtime.notificationReceiptStatus } : {}),
        liveProbeCommand: health.realtime.liveProbeCommand
      }
    } : {})
  };
}
