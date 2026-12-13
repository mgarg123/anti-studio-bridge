import type { ResolveContextBatchResult } from '@anti-studio-bridge/context-engine';
import {
  type ContextPullRequest,
  ContextPullRequestSchema,
} from '@anti-studio-bridge/shared';

export interface PullProtocolLimits {
  maxRequestsPerRound?: number;
  maxLinesPerRange?: number;
  maxRoundTokens?: number;
  maxTotalPullTokens?: number | null;
  defaultSearchMaxResults?: number;
  maxSearchResults?: number;
  defaultTreeMaxEntries?: number;
  maxTreeEntries?: number;
  defaultGitLogLimit?: number;
  maxGitLogLimit?: number;
}

export const PULL_PROTOCOL_LIMITS = {
  maxRequestsPerRound: 12,
  maxLinesPerRange: 250,
  maxRoundTokens: 8_000,
  maxTotalPullTokens: 24_000,
  defaultSearchMaxResults: 12,
  maxSearchResults: 25,
  defaultTreeMaxEntries: 120,
  maxTreeEntries: 500,
  defaultGitLogLimit: 15,
  maxGitLogLimit: 50,
  maxReasonChars: 1_000,
} as const;

export interface PullRequestClampingInfo {
  originalCount: number;
  keptCount: number;
  droppedOverflowCount: number;
  droppedOverflowLabels: string[];
  droppedInvalidCount: number;
  droppedInvalidErrors: string[];
}

export type ParsedPullRequestResult =
  | { detected: false }
  | { detected: true; valid: true; request: ContextPullRequest; clamped?: PullRequestClampingInfo }
  | { detected: true; valid: false; error: string };

const FENCE_RE =
  /(?:```anti-studio-context-request\s*\r?\n|code\s+anti-studio-context-request[^\n{]*)\s*([\s\S]*?)(?:```|$)/i;
const UNIFIED_DIFF_RE = /```diff\b[\s\S]*?(?:^|\n)---\s+a\/[\s\S]*?(?:^|\n)\+\+\+\s+b\//m;
const PATCH_JSON_RE = /```json\s*\r?\n[\s\S]*?"files"\s*:\s*\[[\s\S]*?"(?:edits|content|mode)"[\s\S]*?```/i;
const MAX_OUTSIDE_PROSE_CHARS = 1200;

export function buildPullProtocolPreamble(
  maxPullRounds: number | null,
  limits?: PullProtocolLimits,
): string {
  const maxRequests = limits?.maxRequestsPerRound ?? PULL_PROTOCOL_LIMITS.maxRequestsPerRound;
  const maxLines = limits?.maxLinesPerRange ?? PULL_PROTOCOL_LIMITS.maxLinesPerRange;
  const maxRoundTokens = limits?.maxRoundTokens ?? PULL_PROTOCOL_LIMITS.maxRoundTokens;
  const maxTotalTokens =
    limits && 'maxTotalPullTokens' in limits
      ? limits.maxTotalPullTokens
      : PULL_PROTOCOL_LIMITS.maxTotalPullTokens;
  const defaultSearchResults = limits?.defaultSearchMaxResults ?? PULL_PROTOCOL_LIMITS.defaultSearchMaxResults;
  const maxSearchResults = limits?.maxSearchResults ?? PULL_PROTOCOL_LIMITS.maxSearchResults;
  const defaultTreeMaxEntries = limits?.defaultTreeMaxEntries ?? PULL_PROTOCOL_LIMITS.defaultTreeMaxEntries;
  const maxTreeEntries = limits?.maxTreeEntries ?? PULL_PROTOCOL_LIMITS.maxTreeEntries;
  const defaultGitLogLimit = limits?.defaultGitLogLimit ?? PULL_PROTOCOL_LIMITS.defaultGitLogLimit;
  const maxGitLogLimit = limits?.maxGitLogLimit ?? PULL_PROTOCOL_LIMITS.maxGitLogLimit;
  const roundsSummary =
    maxPullRounds === null
      ? 'unlimited rounds available — stop as soon as you have sufficient context'
      : `up to ${maxPullRounds} round(s) available`;
  const totalBudgetSummary =
    maxTotalTokens === null || maxTotalTokens === undefined
      ? 'unlimited across rounds'
      : `~${maxTotalTokens} est. tokens total across all rounds`;

  return [
    '## On-Demand Context Pull Protocol',
    `If the provided repository context is sufficient, answer directly. Only if critical implementation details are missing (never guess or generate edits against a \`[SKELETON]\` or omitted line range), respond ONLY with a single fenced \`anti-studio-context-request\` JSON block batching all needed lookups (${roundsSummary}):`,
    '',
    'Hard schema & budget limits:',
    `- Max requests per round: ${maxRequests} (overflow items beyond ${maxRequests} are dropped and reported in the delivery header)`,
    `- \`lines\`: max ${maxLines} lines per request (wider ranges are clamped to ${maxLines} lines from \`startLine\`)`,
    '- `file`: supported `mode` values are `"skeleton"` | `"full"` (default `"full"`)',
    `- \`search\`: \`query\` min 2 chars; optional \`glob\`; optional \`maxResults\` 1-${maxSearchResults} (default ${defaultSearchResults})`,
    '- `references`: `symbol` required; optional `path`',
    `- \`tree\`: optional \`glob\`; optional \`maxEntries\` 1-${maxTreeEntries} (default ${defaultTreeMaxEntries}) — fast file discovery with line counts`,
    `- \`git\`: \`mode\` is \`"status"\` | \`"diff"\` | \`"log"\`; optional repo-relative \`path\`; optional \`limit\` 1-${maxGitLogLimit} for \`"log"\` (default ${defaultGitLogLimit})`,
    `- Token budget: ~${maxRoundTokens} est. tokens per round (${totalBudgetSummary})`,
    '',
    '```anti-studio-context-request',
    '{',
    '  "reason": "Why these items are needed",',
    '  "requests": [',
    '    { "kind": "symbol", "path": "relative/path.ts", "symbol": "ClassName.methodName" },',
    '    { "kind": "lines", "path": "relative/path.ts", "startLine": 100, "endLine": 180 },',
    '    { "kind": "file", "path": "relative/path.ts", "mode": "skeleton" },',
    `    { "kind": "search", "query": "exactIdentifier", "glob": "packages/**", "maxResults": ${defaultSearchResults} },`,
    '    { "kind": "references", "symbol": "exportedSymbol" },',
    `    { "kind": "tree", "glob": "packages/**", "maxEntries": ${defaultTreeMaxEntries} },`,
    '    { "kind": "git", "mode": "status" }',
    '  ]',
    '}',
    '```',
  ].join('\n');
}

export function parseContextPullRequest(responseText: string): ParsedPullRequestResult {
  const match = FENCE_RE.exec(responseText);
  if (!match?.[1]) {
    return { detected: false };
  }

  // False-positive guard: if the response already contains a final patch/diff or substantial final prose,
  // treat the fenced block as documentation/discussion rather than an active context pull request.
  if (UNIFIED_DIFF_RE.test(responseText) || PATCH_JSON_RE.test(responseText)) {
    return { detected: false };
  }

  const outsideText = responseText.replace(match[0], '').trim();
  if (outsideText.length > MAX_OUTSIDE_PROSE_CHARS) {
    return { detected: false };
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(match[1].trim());
  } catch (err) {
    return {
      detected: true,
      valid: false,
      error: `Invalid JSON inside anti-studio-context-request block: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const validated = ContextPullRequestSchema.safeParse(parsedJson);
  if (validated.success) {
    return {
      detected: true,
      valid: true,
      request: validated.data,
    };
  }

  // Graceful clamping / partial fulfillment when >12 requests are returned
  const clamped = tryClampOversizedPullRequest(parsedJson);
  if (clamped) {
    return clamped;
  }

  return {
    detected: true,
    valid: false,
    error: `Invalid anti-studio-context-request payload: ${validated.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
  };
}

function tryClampOversizedPullRequest(parsedJson: unknown): ParsedPullRequestResult | null {
  if (!parsedJson || typeof parsedJson !== 'object' || Array.isArray(parsedJson)) {
    return null;
  }
  const obj = parsedJson as Record<string, unknown>;
  if (typeof obj.reason !== 'string' || obj.reason.trim().length === 0) {
    return null;
  }
  if (!Array.isArray(obj.requests) || obj.requests.length <= PULL_PROTOCOL_LIMITS.maxRequestsPerRound) {
    return null;
  }

  const normalizedReason = obj.reason.trim().slice(0, PULL_PROTOCOL_LIMITS.maxReasonChars);
  const validRequests: ContextPullRequest['requests'] = [];
  const droppedOverflowLabels: string[] = [];
  const droppedInvalidErrors: string[] = [];

  for (let idx = 0; idx < obj.requests.length; idx++) {
    const rawItem = obj.requests[idx];
    const itemValidation = ContextPullRequestSchema.safeParse({
      reason: normalizedReason,
      requests: [rawItem],
    });
    if (!itemValidation.success) {
      const issueSummary = itemValidation.error.issues
        .map((i) => `${i.path.slice(1).join('.') || 'item'}: ${i.message}`)
        .join('; ');
      droppedInvalidErrors.push(`requests[${idx}]: ${issueSummary}`);
      continue;
    }
    const validItem = itemValidation.data.requests[0]!;
    if (validRequests.length < PULL_PROTOCOL_LIMITS.maxRequestsPerRound) {
      validRequests.push(validItem);
    } else {
      droppedOverflowLabels.push(describePullItem(validItem));
    }
  }

  if (validRequests.length === 0) {
    return null;
  }

  const finalValidated = ContextPullRequestSchema.safeParse({
    reason: normalizedReason,
    requests: validRequests,
  });
  if (!finalValidated.success) {
    return null;
  }

  return {
    detected: true,
    valid: true,
    request: finalValidated.data,
    clamped: {
      originalCount: obj.requests.length,
      keptCount: finalValidated.data.requests.length,
      droppedOverflowCount: droppedOverflowLabels.length,
      droppedOverflowLabels,
      droppedInvalidCount: droppedInvalidErrors.length,
      droppedInvalidErrors,
    },
  };
}

export function formatPullResponsePrompt(params: {
  round: number;
  maxRounds: number | null;
  reason: string;
  batch: ResolveContextBatchResult;
  isFinalRound: boolean;
  clamped?: PullRequestClampingInfo;
}): string {
  const roundLabel =
    params.maxRounds === null ? `Pull Round ${params.round}` : `Pull Round ${params.round}/${params.maxRounds}`;
  const sections: string[] = [
    `# Delivered Context (${roundLabel})`,
    `Fulfilled ${params.batch.fulfilledCount} item(s), deduplicated ${params.batch.deduplicatedCount}, denied ${params.batch.deniedCount} (~${params.batch.totalEstimatedTokens} est. tokens).`,
  ];

  if (params.clamped) {
    const c = params.clamped;
    const clampParts: string[] = [
      `Request batch had ${c.originalCount} items (limit: ${PULL_PROTOCOL_LIMITS.maxRequestsPerRound} per round); processed first ${c.keptCount} valid item(s).`,
    ];
    if (c.droppedOverflowCount > 0) {
      clampParts.push(
        `Dropped ${c.droppedOverflowCount} overflow item(s): ${c.droppedOverflowLabels.join('; ')}.`,
      );
    }
    if (c.droppedInvalidCount > 0) {
      clampParts.push(
        `Skipped ${c.droppedInvalidCount} invalid item(s): ${c.droppedInvalidErrors.join('; ')}.`,
      );
    }
    sections.push(`> **Clamped Request Batch**: ${clampParts.join(' ')}`);
  }

  sections.push('');

  for (const item of params.batch.items) {
    const label = describePullItem(item.request);
    if (item.status === 'fulfilled' && item.content !== undefined) {
      const note = formatItemHeaderNote(item);
      sections.push(
        `### ${label}${note ? ` — ${note}` : ''}`,
        '```',
        item.content,
        '```',
        '',
      );
    } else {
      sections.push(`- **${label}** [${item.status}]: ${item.note ?? 'Unavailable'}`);
    }
  }

  if (params.isFinalRound) {
    sections.push(
      '',
      '**FINAL_CONTEXT_ROUND**: No further context requests will be fulfilled. Do not emit another `anti-studio-context-request` block; provide your complete final analysis or patch now.',
    );
  } else {
    sections.push(
      '',
      'Continue with the original task. If you now have sufficient context, provide your complete final answer/patch directly.',
    );
  }

  return sections.join('\n');
}

export function formatInvalidPullCorrectionPrompt(error: string, isFinalRound: boolean): string {
  return [
    `Your \`anti-studio-context-request\` block could not be processed: ${error}`,
    isFinalRound
      ? '**FINAL_CONTEXT_ROUND**: Do not emit another context request; provide your complete final answer/patch using the context already provided.'
      : 'Either provide a valid `anti-studio-context-request` JSON block or proceed directly with your final answer/patch.',
  ].join('\n\n');
}

type BatchItem = ResolveContextBatchResult['items'][number];

function countContentLines(content: string): number {
  const trimmed = content.trim();
  if (trimmed.length === 0) {
    return 0;
  }
  return trimmed.split(/\r?\n/).filter((line) => line.trim().length > 0).length;
}

function formatItemHeaderNote(item: BatchItem): string {
  const baseNote = item.note?.trim() ?? '';
  if (item.request.kind === 'tree') {
    const shown =
      typeof item.shownMatches === 'number'
        ? item.shownMatches
        : item.content !== undefined
          ? countContentLines(item.content)
          : 0;
    if (typeof item.totalMatches === 'number') {
      const isTruncated = Boolean(item.truncated) || item.totalMatches > shown;
      const summary = isTruncated
        ? `showing ${shown} of ${item.totalMatches} files (truncated; refine glob or increase maxEntries up to ${PULL_PROTOCOL_LIMITS.maxTreeEntries})`
        : `showing ${shown} of ${item.totalMatches} files`;
      if (!baseNote) {
        return summary;
      }
      return baseNote.toLowerCase().includes('showing ') ? baseNote : `${baseNote} — ${summary}`;
    }
    return baseNote;
  }

  if (item.request.kind !== 'search' && item.request.kind !== 'references') {
    return baseNote;
  }

  const shown =
    typeof item.shownMatches === 'number'
      ? item.shownMatches
      : item.content !== undefined
        ? countContentLines(item.content)
        : 0;

  if (typeof item.totalMatches === 'number') {
    const isTruncated = Boolean(item.truncated) || item.totalMatches > shown;
    const summary = isTruncated
      ? `showing ${shown} of ${item.totalMatches} matches (truncated; refine query/glob${item.request.kind === 'search' ? ` or increase maxResults up to ${PULL_PROTOCOL_LIMITS.maxSearchResults}` : ''})`
      : `showing ${shown} of ${item.totalMatches} matches`;
    if (!baseNote) {
      return summary;
    }
    return baseNote.toLowerCase().includes('showing ') ? baseNote : `${baseNote} — ${summary}`;
  }

  if (item.request.kind === 'search') {
    const cap = item.request.maxResults ?? PULL_PROTOCOL_LIMITS.defaultSearchMaxResults;
    const hitCap = Boolean(item.truncated) || (cap > 0 && shown >= cap);
    const summary = hitCap
      ? `showing ${shown} of ${shown}+ matches (hit maxResults=${cap} cap; additional matches may be truncated — refine query/glob or increase maxResults up to ${PULL_PROTOCOL_LIMITS.maxSearchResults})`
      : `showing ${shown} of ${shown} matches`;
    return baseNote ? `${baseNote} (${summary})` : summary;
  }

  const refSummary = item.truncated
    ? `showing ${shown} matches (truncated; additional references may exist — pass optional path filter)`
    : `showing ${shown} of ${shown} matches`;
  return baseNote ? `${baseNote} (${refSummary})` : refSummary;
}

function describePullItem(req: ContextPullRequest['requests'][number]): string {
  switch (req.kind) {
    case 'lines':
      return `lines \`${req.path}\` (L${req.startLine}-L${req.endLine})`;
    case 'symbol':
      return `symbol \`${req.symbol}\` in \`${req.path}\``;
    case 'file':
      return `file \`${req.path}\` (${req.mode})`;
    case 'search':
      return `search "${req.query}"${req.glob ? ` (${req.glob})` : ''}`;
    case 'references':
      return `references to \`${req.symbol}\``;
    case 'tree':
      return `tree${req.glob ? ` (${req.glob})` : ''}`;
    case 'git':
      return `git ${req.mode}${req.path ? ` \`${req.path}\`` : ''}`;
  }
}
