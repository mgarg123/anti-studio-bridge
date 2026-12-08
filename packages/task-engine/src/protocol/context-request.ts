import type { ResolveContextBatchResult } from '@anti-studio-bridge/context-engine';
import {
  type ContextPullRequest,
  ContextPullRequestSchema,
} from '@anti-studio-bridge/shared';

export type ParsedPullRequestResult =
  | { detected: false }
  | { detected: true; valid: true; request: ContextPullRequest }
  | { detected: true; valid: false; error: string };

const FENCE_RE =
  /(?:```anti-studio-context-request\s*\r?\n|code\s+anti-studio-context-request[^\n{]*)\s*([\s\S]*?)(?:```|$)/i;
const UNIFIED_DIFF_RE = /```diff\b[\s\S]*?(?:^|\n)---\s+a\/[\s\S]*?(?:^|\n)\+\+\+\s+b\//m;
const PATCH_JSON_RE = /```json\s*\r?\n[\s\S]*?"files"\s*:\s*\[[\s\S]*?"(?:edits|content|mode)"[\s\S]*?```/i;
const MAX_OUTSIDE_PROSE_CHARS = 1200;

export function buildPullProtocolPreamble(maxPullRounds: number): string {
  return [
    '## On-Demand Context Pull Protocol',
    `If the provided repository context is sufficient, answer directly. Only if critical implementation details are missing (never guess or generate edits against a \`[SKELETON]\` or omitted line range), respond ONLY with a single fenced \`anti-studio-context-request\` JSON block batching all needed lookups (up to ${maxPullRounds} round(s) available):`,
    '```anti-studio-context-request',
    '{',
    '  "reason": "Why these items are needed",',
    '  "requests": [',
    '    { "kind": "symbol", "path": "relative/path.ts", "symbol": "ClassName.methodName" },',
    '    { "kind": "lines", "path": "relative/path.ts", "startLine": 100, "endLine": 180 },',
    '    { "kind": "file", "path": "relative/path.ts", "mode": "skeleton" },',
    '    { "kind": "search", "query": "exactIdentifier", "glob": "packages/**" },',
    '    { "kind": "references", "symbol": "exportedSymbol" }',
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
  if (!validated.success) {
    return {
      detected: true,
      valid: false,
      error: `Invalid anti-studio-context-request payload: ${validated.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
    };
  }

  return {
    detected: true,
    valid: true,
    request: validated.data,
  };
}

export function formatPullResponsePrompt(params: {
  round: number;
  maxRounds: number;
  reason: string;
  batch: ResolveContextBatchResult;
  isFinalRound: boolean;
}): string {
  const sections: string[] = [
    `# Delivered Context (Pull Round ${params.round}/${params.maxRounds})`,
    `Fulfilled ${params.batch.fulfilledCount} item(s), deduplicated ${params.batch.deduplicatedCount}, denied ${params.batch.deniedCount} (~${params.batch.totalEstimatedTokens} est. tokens).`,
    '',
  ];

  for (const item of params.batch.items) {
    const label = describePullItem(item.request);
    if (item.status === 'fulfilled' && item.content !== undefined) {
      sections.push(
        `### ${label}${item.note ? ` — ${item.note}` : ''}`,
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
  }
}
