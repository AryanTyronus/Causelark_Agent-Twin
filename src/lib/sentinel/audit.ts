import type { SentinelAuditEvent } from './contracts';

export interface AuditRecorderOptions {
  runId?: string;
  agentId?: string | null;
  now?: () => Date;
}

export class SentinelAuditTrail {
  private readonly events: SentinelAuditEvent[] = [];
  private readonly now: () => Date;

  constructor(private readonly options: AuditRecorderOptions = {}) {
    this.now = options.now ?? (() => new Date());
  }

  record(
    eventType: string,
    message: string,
    data: Record<string, unknown>,
    toolName: string | null = null,
  ): SentinelAuditEvent {
    const event: SentinelAuditEvent = {
      eventId: `sentinel-audit-${this.events.length + 1}`,
      eventType,
      message,
      data,
      runId: this.options.runId ?? '',
      agentId: this.options.agentId ?? null,
      toolName,
      timestamp: this.now().toISOString(),
    };
    this.events.push(event);
    return event;
  }

  snapshot(): SentinelAuditEvent[] {
    return structuredClone(this.events);
  }
}
