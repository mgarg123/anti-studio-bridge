import { parseUnifiedDiff, repairHunkCounts } from '../parser/diff-parser.js';
import {
  type FileValidationIssue,
  validateParsedPatch,
} from '../validator/patch-validator.js';

export interface PatchFileSummary {
  path: string;
  kind: 'modify' | 'create' | 'delete';
  hunkCount: number;
  insertions: number;
  deletions: number;
}

export interface PatchPreviewResult {
  valid: boolean;
  canApplySafely: boolean;
  files: PatchFileSummary[];
  totalInsertions: number;
  totalDeletions: number;
  dirtyFiles: string[];
  issues: FileValidationIssue[];
  patchText: string;
}

export function previewPatch(
  patchText: string,
  repositoryRoot: string,
  options?: { allowDirtyFiles?: boolean; repairHunks?: boolean },
): PatchPreviewResult {
  const rawParsed = parseUnifiedDiff(patchText);
  const parsed = options?.repairHunks === false ? rawParsed : repairHunkCounts(rawParsed);
  const validation = validateParsedPatch(parsed, repositoryRoot, options);

  let totalInsertions = 0;
  let totalDeletions = 0;

  const files: PatchFileSummary[] = parsed.files.map((file) => {
    let insertions = 0;
    let deletions = 0;
    for (const hunk of file.hunks) {
      for (const line of hunk.lines) {
        if (line.type === 'add') {
          insertions += 1;
        } else if (line.type === 'delete') {
          deletions += 1;
        }
      }
    }
    totalInsertions += insertions;
    totalDeletions += deletions;
    return {
      path: file.targetPath,
      kind: file.kind,
      hunkCount: file.hunks.length,
      insertions,
      deletions,
    };
  });

  return {
    valid: validation.valid,
    canApplySafely: validation.canApplySafely,
    files,
    totalInsertions,
    totalDeletions,
    dirtyFiles: validation.dirtyFiles,
    issues: validation.issues,
    patchText: parsed.rawPatch,
  };
}
