export * from './parser/diff-parser.js';
export * from './validator/patch-validator.js';
export * from './preview/patch-preview.js';
export * from './apply/patch-applier.js';
export * from './apply/test-verifier.js';
export * from './json/json-edits.js';

import { extractUnifiedDiffFromResponse, recountUnifiedDiff } from './parser/diff-parser.js';
import { buildUnifiedDiffFromJsonPatch, extractJsonPatchFromResponse } from './json/json-edits.js';

/**
 * Extracts either a unified diff (with repaired hunk counts) or a structured JSON edit
 * payload converted locally against repositoryRoot into a clean unified diff.
 */
export function extractPatchFromResponse(
  responseText: string,
  repositoryRoot?: string,
): { patchText: string; format: 'unified_diff' | 'json_edits'; summary?: string } | null {
  const jsonPatch = extractJsonPatchFromResponse(responseText);
  if (jsonPatch && repositoryRoot) {
    const patchText = buildUnifiedDiffFromJsonPatch(jsonPatch, repositoryRoot);
    return {
      patchText,
      format: 'json_edits',
      ...(jsonPatch.summary ? { summary: jsonPatch.summary } : {}),
    };
  }

  const rawDiff = extractUnifiedDiffFromResponse(responseText);
  if (rawDiff) {
    try {
      return {
        patchText: recountUnifiedDiff(rawDiff),
        format: 'unified_diff',
      };
    } catch {
      return {
        patchText: rawDiff,
        format: 'unified_diff',
      };
    }
  }

  return null;
}
