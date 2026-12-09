import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  applyPatchSafely,
  extractPatchFromResponse,
  extractUnifiedDiffFromResponse,
  parseUnifiedDiff,
  previewPatch,
  recountUnifiedDiff,
  resolveVerificationCommand,
  rollbackPatch,
  runPostPatchVerification,
} from '@anti-studio-bridge/patch-engine';
import { AntiStudioBridgeError } from '@anti-studio-bridge/shared';

function initTempGitRepo(): { repoDir: string; patchesDir: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'anti-studio-patch-test-'));
  const repoDir = path.join(root, 'repo');
  const patchesDir = path.join(root, 'patches');
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.mkdirSync(patchesDir, { recursive: true });

  fs.writeFileSync(
    path.join(repoDir, 'src/math.ts'),
    'export function add(a: number, b: number): number {\n  return a + b;\n}\n',
    'utf8',
  );

  execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });

  return { repoDir, patchesDir };
}

describe('patch-engine', () => {
  const roots: string[] = [];

  afterEach(() => {
    while (roots.length > 0) {
      fs.rmSync(roots.pop()!, { recursive: true, force: true });
    }
  });

  it('extracts, previews, applies with backup, and rolls back unified diffs cleanly', () => {
    const { repoDir, patchesDir } = initTempGitRepo();
    roots.push(path.dirname(repoDir));

    const markdownResponse = [
      'Here is the fix:',
      '',
      '```diff',
      '--- a/src/math.ts',
      '+++ b/src/math.ts',
      '@@ -1,3 +1,3 @@',
      ' export function add(a: number, b: number): number {',
      '-  return a + b;',
      '+  return Number(a) + Number(b);',
      ' }',
      '--- /dev/null',
      '+++ b/src/sub.ts',
      '@@ -0,0 +1,3 @@',
      '+export function sub(a: number, b: number): number {',
      '+  return a - b;',
      '+}',
      '```',
    ].join('\n');

    const extracted = extractUnifiedDiffFromResponse(markdownResponse);
    expect(extracted).toBeTruthy();

    const preview = previewPatch(extracted!, repoDir);
    expect(preview.valid).toBe(true);
    expect(preview.canApplySafely).toBe(true);
    expect(preview.totalInsertions).toBe(4);
    expect(preview.totalDeletions).toBe(1);
    expect(fs.existsSync(path.join(repoDir, 'src/sub.ts'))).toBe(false);

    // Must reject unapproved application
    expect(() =>
      applyPatchSafely({
        taskId: 'task_p4_1',
        patchText: extracted!,
        repositoryRoot: repoDir,
        patchesDir,
        approved: false,
      }),
    ).toThrowError(AntiStudioBridgeError);

    // Apply with approval
    const applied = applyPatchSafely({
      taskId: 'task_p4_1',
      patchText: extracted!,
      repositoryRoot: repoDir,
      patchesDir,
      approved: true,
    });
    expect(applied.modifiedFiles).toEqual(['src/math.ts']);
    expect(applied.createdFiles).toEqual(['src/sub.ts']);
    expect(fs.readFileSync(path.join(repoDir, 'src/math.ts'), 'utf8')).toContain(
      'return Number(a) + Number(b);',
    );
    expect(fs.existsSync(path.join(repoDir, 'src/sub.ts'))).toBe(true);

    // Rollback restores original file and removes created file
    const rolled = rollbackPatch('task_p4_1', patchesDir, repoDir);
    expect(rolled.restoredFiles).toEqual(['src/math.ts']);
    expect(rolled.removedCreatedFiles).toEqual(['src/sub.ts']);
    expect(fs.readFileSync(path.join(repoDir, 'src/math.ts'), 'utf8')).toContain('return a + b;');
    expect(fs.existsSync(path.join(repoDir, 'src/sub.ts'))).toBe(false);
  });

  it('blocks path traversal, forbidden files, hunk mismatches, and dirty git files', () => {
    const { repoDir, patchesDir } = initTempGitRepo();
    roots.push(path.dirname(repoDir));

    // Path traversal attempt
    const traversalPatch = [
      '--- a/../../etc/passwd',
      '+++ b/../../etc/passwd',
      '@@ -1,1 +1,1 @@',
      '-root',
      '+hacked',
    ].join('\n');
    const traversalPreview = previewPatch(traversalPatch, repoDir);
    expect(traversalPreview.valid).toBe(false);
    expect(traversalPreview.issues.some((i) => i.code === 'PATH_TRAVERSAL')).toBe(true);

    // Forbidden .env target
    const envPatch = [
      '--- /dev/null',
      '+++ b/.env.production',
      '@@ -0,0 +1,1 @@',
      '+KEY=1',
    ].join('\n');
    const envPreview = previewPatch(envPatch, repoDir);
    expect(envPreview.valid).toBe(false);
    expect(envPreview.issues.some((i) => i.code === 'FORBIDDEN_TARGET')).toBe(true);

    // Hunk count mismatch detected in strict mode, and auto-repaired by default
    const badHunk = [
      '--- a/src/math.ts',
      '+++ b/src/math.ts',
      '@@ -1,10 +1,3 @@',
      ' export function add(a: number, b: number): number {',
      '-  return a + b;',
      '+  return a + b + 0;',
      ' }',
    ].join('\n');
    expect(
      previewPatch(badHunk, repoDir, { repairHunks: false }).issues.some(
        (i) => i.code === 'HUNK_COUNT_MISMATCH',
      ),
    ).toBe(true);
    const repairedPreview = previewPatch(badHunk, repoDir);
    expect(repairedPreview.valid).toBe(true);
    expect(recountUnifiedDiff(badHunk)).toContain('@@ -1,3 +1,3 @@');

    // Uncommitted local change protection
    fs.writeFileSync(
      path.join(repoDir, 'src/math.ts'),
      'export function add(a: number, b: number): number {\n  // user local edit\n  return a + b;\n}\n',
      'utf8',
    );
    const validPatchAgainstCommitted = [
      '--- a/src/math.ts',
      '+++ b/src/math.ts',
      '@@ -1,3 +1,3 @@',
      ' export function add(a: number, b: number): number {',
      '-  return a + b;',
      '+  return a + b + 1;',
      ' }',
    ].join('\n');
    const dirtyPreview = previewPatch(validPatchAgainstCommitted, repoDir);
    expect(dirtyPreview.valid).toBe(false);
    expect(dirtyPreview.dirtyFiles).toContain('src/math.ts');
    expect(dirtyPreview.issues.some((i) => i.code === 'UNCOMMITTED_CHANGES')).toBe(true);
    expect(() =>
      applyPatchSafely({
        taskId: 'task_dirty',
        patchText: validPatchAgainstCommitted,
        repositoryRoot: repoDir,
        patchesDir,
        approved: true,
      }),
    ).toThrowError(AntiStudioBridgeError);

    expect(() => parseUnifiedDiff('')).toThrowError(AntiStudioBridgeError);
  });

  it('rejects symlink escapes and parses multi-file blank-line-separated and unfenced diffs', () => {
    const { repoDir, patchesDir } = initTempGitRepo();
    const root = path.dirname(repoDir);
    roots.push(root);

    // Symlink pointing outside repositoryRoot
    const outsideFile = path.join(root, 'outside.txt');
    fs.writeFileSync(outsideFile, 'original outside\n', 'utf8');
    fs.symlinkSync(outsideFile, path.join(repoDir, 'src/escape-link.txt'));

    const symlinkPatch = [
      '--- a/src/escape-link.txt',
      '+++ b/src/escape-link.txt',
      '@@ -1,1 +1,1 @@',
      '-original outside',
      '+pwnd outside',
    ].join('\n');
    const symPreview = previewPatch(symlinkPatch, repoDir);
    expect(symPreview.valid).toBe(false);
    expect(symPreview.issues.some((i) => i.code === 'PATH_TRAVERSAL')).toBe(true);
    expect(() =>
      applyPatchSafely({
        taskId: 'task_sym',
        patchText: symlinkPatch,
        repositoryRoot: repoDir,
        patchesDir,
        approved: true,
      }),
    ).toThrowError(AntiStudioBridgeError);
    expect(fs.readFileSync(outsideFile, 'utf8')).toBe('original outside\n');

    // Multi-file diff with blank line separator + unfenced trailing prose
    const rawResponseWithBlankAndProse = [
      'Here is the raw patch:',
      '--- a/src/math.ts',
      '+++ b/src/math.ts',
      '@@ -1,3 +1,3 @@',
      ' export function add(a: number, b: number): number {',
      '-  return a + b;',
      '+  return a + b + 0;',
      ' }',
      '',
      '--- /dev/null',
      '+++ b/src/extra.ts',
      '@@ -0,0 +1,1 @@',
      '+export const ok = true;',
      '',
      'That covers both files and keeps everything clean.',
    ].join('\n');

    const extracted = extractUnifiedDiffFromResponse(rawResponseWithBlankAndProse);
    expect(extracted).toBeTruthy();
    const preview = previewPatch(extracted!, repoDir);
    expect(preview.valid).toBe(true);
    expect(preview.files.map((f) => f.path)).toEqual(['src/math.ts', 'src/extra.ts']);
  });

  it('runs post-patch verification safely and blocks invalid script names', async () => {
    const { repoDir } = initTempGitRepo();
    roots.push(path.dirname(repoDir));

    fs.writeFileSync(
      path.join(repoDir, 'package.json'),
      JSON.stringify({
        name: 'verify-test',
        scripts: {
          test: 'node -e "console.log(\'PASS_OK\')"',
          failtest: 'node -e "console.error(\'FAIL_MSG\'); process.exit(1)"',
        },
      }),
      'utf8',
    );

    const pass = await runPostPatchVerification({ repositoryRoot: repoDir });
    expect(pass.passed).toBe(true);
    expect(pass.tailOutput).toContain('PASS_OK');

    const fail = await runPostPatchVerification({
      repositoryRoot: repoDir,
      npmScript: 'failtest',
    });
    expect(fail.passed).toBe(false);
    expect(fail.exitCode).toBe(1);

    await expect(
      runPostPatchVerification({
        repositoryRoot: repoDir,
        npmScript: 'test; rm -rf /',
      }),
    ).rejects.toThrowError(AntiStudioBridgeError);
  });

  it('resolves Flutter/Dart auto-detection and explicit allowlisted runners safely', () => {
    const { repoDir } = initTempGitRepo();
    roots.push(path.dirname(repoDir));

    // Pure Dart pubspec.yaml -> dart test
    fs.writeFileSync(
      path.join(repoDir, 'pubspec.yaml'),
      'name: dart_pkg\nenvironment:\n  sdk: ^3.5.0\n',
      'utf8',
    );
    expect(resolveVerificationCommand(repoDir)).toEqual({ cmd: 'dart', args: ['test'] });

    // Flutter pubspec.yaml -> flutter test
    fs.writeFileSync(
      path.join(repoDir, 'pubspec.yaml'),
      'name: flutter_app\ndependencies:\n  flutter:\n    sdk: flutter\n',
      'utf8',
    );
    expect(resolveVerificationCommand(repoDir)).toEqual({ cmd: 'flutter', args: ['test'] });

    // Explicit allowlisted runners
    expect(resolveVerificationCommand(repoDir, 'flutter_analyze')).toEqual({
      cmd: 'flutter',
      args: ['analyze', '--no-fatal-infos'],
    });
    expect(resolveVerificationCommand(repoDir, 'dart_analyze')).toEqual({
      cmd: 'dart',
      args: ['analyze'],
    });

    // Validation errors
    expect(() => resolveVerificationCommand(repoDir, 'npm_script')).toThrowError(
      AntiStudioBridgeError,
    );
    expect(() =>
      resolveVerificationCommand(repoDir, 'flutter_test', 'build'),
    ).toThrowError(AntiStudioBridgeError);
  });

  it('converts multi-file JSON search/replace edits into exact unified diffs and does not truncate undercounted raw diffs', () => {
    const { repoDir, patchesDir } = initTempGitRepo();
    roots.push(path.dirname(repoDir));

    const jsonResponse = [
      'Here are the changes:',
      '```json',
      JSON.stringify({
        summary: 'Update math add() and create mul.ts',
        files: [
          {
            path: 'src/math.ts',
            mode: 'edit',
            edits: [
              {
                target: '  return a + b;',
                replacement: '  return a + b + 0;',
              },
            ],
          },
          {
            path: 'src/mul.ts',
            mode: 'create',
            content: 'export function mul(a: number, b: number): number {\n  return a * b;\n}\n',
          },
        ],
      }),
      '```',
    ].join('\n');

    const converted = extractPatchFromResponse(jsonResponse, repoDir);
    expect(converted).not.toBeNull();
    expect(converted!.format).toBe('json_edits');
    expect(converted!.summary).toBe('Update math add() and create mul.ts');

    const preview = previewPatch(converted!.patchText, repoDir);
    expect(preview.valid).toBe(true);
    expect(preview.canApplySafely).toBe(true);
    expect(preview.files.map((f) => f.path)).toEqual(['src/math.ts', 'src/mul.ts']);

    const applied = applyPatchSafely({
      taskId: 'task_json_1',
      patchText: converted!.patchText,
      repositoryRoot: repoDir,
      patchesDir,
      approved: true,
    });
    expect(applied.modifiedFiles).toEqual(['src/math.ts']);
    expect(applied.createdFiles).toEqual(['src/mul.ts']);
    expect(fs.readFileSync(path.join(repoDir, 'src/math.ts'), 'utf8')).toContain('return a + b + 0;');

    // Rollback before testing raw undercounted multi-file diff extraction
    rollbackPatch('task_json_1', patchesDir, repoDir);

    const undercountedRawDiff = [
      '--- a/src/math.ts',
      '+++ b/src/math.ts',
      '@@ -1,1 +1,1 @@',
      ' export function add(a: number, b: number): number {',
      '-  return a + b;',
      '+  return a + b + 1;',
      ' }',
      '--- /dev/null',
      '+++ b/src/second.ts',
      '@@ -0,0 +1,1 @@',
      '+export const second = 2;',
    ].join('\n');

    const extractedRaw = extractUnifiedDiffFromResponse(undercountedRawDiff);
    expect(extractedRaw).toContain('+++ b/src/second.ts');
    const rawPreview = previewPatch(extractedRaw!, repoDir);
    expect(rawPreview.valid).toBe(true);
    expect(rawPreview.files.map((f) => f.path)).toEqual(['src/math.ts', 'src/second.ts']);

    // Glued AI Studio toolbar chrome (e.g. `code Diffdownloadcontent_copyexpand_less--- a/...`)
    const gluedDiff = [
      'Here is the patch:',
      'code Diffdownloadcontent_copyexpand_less--- a/src/math.ts',
      '+++ b/src/math.ts',
      '@@ -1,3 +1,3 @@',
      ' export function add(a: number, b: number): number {',
      '-  return a + b;',
      '+  return a + b + 2;',
      ' }',
    ].join('\n');
    const extractedGlued = extractUnifiedDiffFromResponse(gluedDiff);
    expect(extractedGlued).toBeTruthy();
    const gluedPreview = previewPatch(extractedGlued!, repoDir);
    expect(gluedPreview.valid).toBe(true);
    expect(gluedPreview.files.map((f) => f.path)).toEqual(['src/math.ts']);
  });

  it('extracts unfenced JSON edit payloads preceded by prose (including stray braces) and followed by trailing text', () => {
    const { repoDir } = initTempGitRepo();
    roots.push(path.dirname(repoDir));

    const payload = {
      summary: 'Overwrite math.ts with brace-containing code',
      files: [
        {
          path: 'src/math.ts',
          mode: 'overwrite',
          content: 'export function add(a: number, b: number): number {\n  return a + b + 42;\n}\n',
        },
      ],
    };

    const prosePlusUnfenced = [
      'UI/UX Analysis & Summary: fixed {unbalanced brace in prose and {other: "note"}',
      JSON.stringify(payload, null, 2),
      '',
      '---',
      '',
      '## Model Thinking Trace',
      'Some trailing thinking text with { extra } braces.',
    ].join('\n');

    const extracted = extractPatchFromResponse(prosePlusUnfenced, repoDir);
    expect(extracted).not.toBeNull();
    expect(extracted!.format).toBe('json_edits');
    expect(extracted!.summary).toBe(payload.summary);

    const preview = previewPatch(extracted!.patchText, repoDir);
    expect(preview.valid).toBe(true);
    expect(preview.canApplySafely).toBe(true);
    expect(preview.files.map((f) => f.path)).toEqual(['src/math.ts']);

    // Inline unfenced JSON on the same line after prose
    const inlineUnfenced = `Here is the JSON payload: ${JSON.stringify(payload)} Done.`;
    const extractedInline = extractPatchFromResponse(inlineUnfenced, repoDir);
    expect(extractedInline).not.toBeNull();
    expect(extractedInline!.format).toBe('json_edits');
  });
});
