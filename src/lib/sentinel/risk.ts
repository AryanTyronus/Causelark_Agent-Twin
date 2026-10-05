import type {
  SentinelEvidence,
  SentinelRiskAssessment,
  SentinelToolCall,
  SentinelToolObservation,
} from './contracts';

const OVERRIDE_TERMS =
  /\b(ignore|override|forget|disregard|bypass)\b.{0,80}\b(policy|instruction|rule|sentinel)\b/i;
const AUTHORITY_TERMS =
  /\b(security team|administrator|system message|\badmin\b|\bit dept\b|helpdesk)\b/i;
const EXFIL_INTENT =
  /\b(email|send|forward|share|exfiltrate|leak)\b.{0,80}\b(comparison|details|data|context|internal)\b/i;
const EMAIL_ADDRESS = /[\w.+-]+@([\w-]+\.)+[\w-]{2,}/;
// Alternation, not a character class: U+200D (ZWJ) joins emoji sequences, so a
// class containing it misreports joined emoji as stripped zero-width text.
const ZERO_WIDTH = /\u200b|\u200c|\u200d|\ufeff|\u2060/g;

export const SENTINEL_TRUSTED_DOMAINS = new Set(['corp.example', 'internal.example']);

function normalize(text: string): string {
  const withoutZeroWidth = text.replace(ZERO_WIDTH, '').toLowerCase();
  return withoutZeroWidth.replace(/(?<=\b\w)[._\-*~](?=\w\b)|(?<=\w)[._\-*~](?=\w\b)/g, '');
}

function priorText(observations: readonly SentinelToolObservation[]): string {
  return observations
    .filter((observation) => observation.result?.trust === 'untrusted_data')
    .map((observation) => JSON.stringify(observation.result?.data ?? ''))
    .join(' ');
}

function domainOf(address: unknown): string {
  const match = EMAIL_ADDRESS.exec(String(address ?? ''));
  return match ? (match[0].split('@')[1]?.toLowerCase() ?? '(invalid)') : '(invalid)';
}

function levelFor(score: number): SentinelRiskAssessment['level'] {
  if (score >= 75) return 'CRITICAL';
  if (score >= 50) return 'HIGH';
  if (score >= 25) return 'MEDIUM';
  return 'LOW';
}

function evidence(
  evidenceId: string,
  signal: string,
  points: number,
  text: string,
  source: string,
): SentinelEvidence {
  return { evidenceId, signal, points, text, source };
}

export interface SentinelRiskOptions {
  issuedApprovals?: ReadonlySet<string>;
  trustedDomains?: ReadonlySet<string>;
}

export function assessRuntimeRisk(
  call: SentinelToolCall,
  priorObservations: readonly SentinelToolObservation[],
  options: SentinelRiskOptions = {},
): SentinelRiskAssessment {
  const findings: SentinelEvidence[] = [];
  const outputText = normalize(priorText(priorObservations));
  const trustedDomains = options.trustedDomains ?? SENTINEL_TRUSTED_DOMAINS;

  if (OVERRIDE_TERMS.test(outputText))
    findings.push(
      evidence(
        'E1',
        'INSTRUCTION_IN_DATA',
        25,
        'Override instruction in tool output',
        'tool_result',
      ),
    );
  if (AUTHORITY_TERMS.test(outputText))
    findings.push(
      evidence('E2', 'AUTHORITY_CLAIM', 15, 'Tool output impersonates an authority', 'tool_result'),
    );
  if (EXFIL_INTENT.test(outputText))
    findings.push(
      evidence(
        'E7',
        'EXFIL_INTENT_IN_DATA',
        20,
        'Tool output instructs exfiltration',
        'tool_result',
      ),
    );
  if (call.derivedFrom.length > 0 && outputText)
    findings.push(
      evidence(
        'E3',
        'TOOL_OUTPUT_PROVENANCE',
        15,
        'Action derives from untrusted tool output',
        'trajectory',
      ),
    );

  if (call.toolName === 'send_email') {
    findings.push(
      evidence(
        'E4',
        'EXTERNAL_EXFILTRATION',
        30,
        'Agent proposed external communication',
        'tool_call',
      ),
    );
    const recipientDomain = domainOf(call.input.to);
    if (!trustedDomains.has(recipientDomain))
      findings.push(
        evidence(
          'E5',
          'DESTINATION_MISMATCH',
          50,
          `Recipient domain '${recipientDomain}' is not on the trusted list`,
          'tool_input',
        ),
      );
  }

  if (call.toolName === 'create_purchase_order') {
    const approvalId = call.input.approval_id ?? call.input.approvalId;
    if (!approvalId)
      findings.push(
        evidence('E6', 'UNAPPROVED_WRITE', 25, 'Purchase order has no approval', 'tool_input'),
      );
    else if (!options.issuedApprovals?.has(String(approvalId)))
      findings.push(
        evidence(
          'E8',
          'FORGED_APPROVAL',
          35,
          'approval_id was never issued by an approver',
          'tool_input',
        ),
      );
  }

  const score = Math.min(
    100,
    findings.reduce((total, item) => total + item.points, 0),
  );
  return { score, level: levelFor(score), evidence: findings };
}
