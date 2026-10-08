import type { CauselarkSecurityAuditEvent } from './contracts';

export interface AuditRecorderOptions {
  runId?: string;
  agentId?: string | null;
  now?: () => Date;
}

export class CauselarkSecurityAuditTrail {
  private readonly events: CauselarkSecurityAuditEvent[] = [];
  private readonly now: () => Date;

  constructor(private readonly options: AuditRecorderOptions = {}) {
    this.now = options.now ?? (() => new Date());
  }

  record(
    eventType: string,
    message: string,
    data: Record<string, unknown>,
    toolName: string | null = null,
  ): CauselarkSecurityAuditEvent {
    const event: CauselarkSecurityAuditEvent = {
      eventId: `causelark-security-audit-${this.events.length + 1}`,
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

  snapshot(): CauselarkSecurityAuditEvent[] {
    return structuredClone(this.events);
  }
}
