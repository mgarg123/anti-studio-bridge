import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ContextEngine, buildDependencyGraph } from '@anti-studio-bridge/context-engine';
import { AntiStudioBridgeError } from '@anti-studio-bridge/shared';

function createTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anti-studio-ctx-test-'));
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'node_modules/pkg'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'dist'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'ignored_dir'), { recursive: true });

  fs.writeFileSync(path.join(dir, '.gitignore'), 'ignored_dir/\n*.log\n', 'utf8');
  fs.writeFileSync(path.join(dir, '.env'), 'API_SECRET=supersecret123\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'secrets.txt'), '-----BEGIN PRIVATE KEY-----\nABC\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'debug.log'), 'ignored log\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'ignored_dir/secret.ts'), 'export const x = 1;\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'node_modules/pkg/index.js'), 'module.exports = 1;\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'dist/app.js'), 'console.log(1);\n', 'utf8');

  fs.writeFileSync(
    path.join(dir, 'src/tokenVerifier.ts'),
    'export function verifySessionToken(token: string): boolean {\n  return token.length > 10;\n}\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(dir, 'src/authHandler.ts'),
    "import { verifySessionToken } from './tokenVerifier.js';\nexport function handleAuth(t: string): boolean {\n  return verifySessionToken(t);\n}\n",
    'utf8',
  );
  fs.writeFileSync(
    path.join(dir, 'tests/authHandler.test.ts'),
    "import { handleAuth } from '../src/authHandler.js';\nconsole.log(handleAuth('12345678901'));\n",
    'utf8',
  );
  fs.writeFileSync(
    path.join(dir, 'src/unrelatedMath.ts'),
    'export function addNumbers(a: number, b: number): number {\n  return a + b;\n}\n',
    'utf8',
  );

  return dir;
}

describe('context-engine', () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) {
      fs.rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  it('filters secrets, gitignored paths, and build outputs while ranking dependencies and tests', () => {
    const repo = createTempRepo();
    dirs.push(repo);

    const engine = new ContextEngine();
    const result = engine.buildBundle({
      repositoryRoot: repo,
      taskDescription: 'Debug handleAuth session validation',
      taskType: 'debugging',
      budgetTokens: 8000,
    });

    const paths = result.manifest.files.map((f) => f.relativePath);
    expect(paths).toContain('src/authHandler.ts');
    expect(paths).toContain('src/tokenVerifier.ts');
    expect(paths).toContain('tests/authHandler.test.ts');

    // Never include secrets, gitignored files, node_modules, or dist
    expect(paths).not.toContain('.env');
    expect(paths).not.toContain('secrets.txt');
    expect(paths).not.toContain('debug.log');
    expect(paths).not.toContain('ignored_dir/secret.ts');
    expect(paths).not.toContain('node_modules/pkg/index.js');
    expect(paths).not.toContain('dist/app.js');

    expect(result.manifest.tokenCountNote).toBe('estimated');
    expect(result.promptText).toContain('1: import { verifySessionToken }');
    expect(result.manifest.warnings.some((w) => w.includes('private key material'))).toBe(true);
  });

  it('enforces context budget and blocks path traversal in includedFiles', () => {
    const repo = createTempRepo();
    dirs.push(repo);

    // Add a large file so budget truncation/omission triggers
    fs.writeFileSync(
      path.join(repo, 'src/largeHelper.ts'),
      Array.from({ length: 400 }, (_, i) => `export const line_${i} = ${i};`).join('\n'),
      'utf8',
    );

    const engine = new ContextEngine();
    const tight = engine.buildBundle({
      repositoryRoot: repo,
      taskDescription: 'Inspect handleAuth and largeHelper',
      taskType: 'code_review',
      budgetTokens: 900,
    });

    expect(tight.manifest.estimatedTokens).toBeLessThanOrEqual(1100);
    expect(tight.manifest.warnings.some((w) => w.includes('omitted due to context budget'))).toBe(
      true,
    );

    expect(() =>
      engine.buildBundle({
        repositoryRoot: repo,
        taskDescription: 'Inspect external file',
        taskType: 'code_review',
        includedFiles: ['../outside.ts'],
        budgetTokens: 4000,
      }),
    ).toThrowError(AntiStudioBridgeError);
  });

  it('redacts inline token and API key patterns from bundled context files', () => {
    const repo = createTempRepo();
    dirs.push(repo);

    fs.writeFileSync(
      path.join(repo, 'src/clientConfig.ts'),
      'export const sampleKey = "AIzaSyD12345678901234567890abcdef";\n',
      'utf8',
    );

    const engine = new ContextEngine();
    const res = engine.buildBundle({
      repositoryRoot: repo,
      taskDescription: 'Inspect clientConfig sampleKey',
      taskType: 'security_review',
      budgetTokens: 8000,
    });

    expect(res.promptText).not.toContain('AIzaSyD12345678901234567890abcdef');
    expect(res.promptText).toContain('[REDACTED]');
    expect(res.manifest.warnings.some((w) => w.includes('Redacted potential inline token'))).toBe(
      true,
    );
  });

  it('respects nested .gitignore, uses AST slicing on large TS files, and deduplicates unchanged files', () => {
    const repo = createTempRepo();
    dirs.push(repo);

    // Nested .gitignore inside subpkg
    fs.mkdirSync(path.join(repo, 'subpkg/generated'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'subpkg/.gitignore'), 'generated/\n*.tmp.ts\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'subpkg/generated/out.ts'), 'export const g = 1;\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'subpkg/scratch.tmp.ts'), 'export const t = 1;\n', 'utf8');

    // Large >250 line TS file where only one function matches the task
    const fillerFns = Array.from({ length: 30 }, (_, idx) =>
      [
        `export function unrelatedHelper${idx}(x: number): number {`,
        `  const a = x + ${idx};`,
        `  const b = a * 2;`,
        `  const c = b - 1;`,
        `  const d = c + 3;`,
        `  const e = d + 4;`,
        `  const f = e + 5;`,
        `  return f;`,
        `}`,
      ].join('\n'),
    ).join('\n\n');

    const largeTs = [
      "import { verifySessionToken } from './tokenVerifier.js';",
      '',
      fillerFns,
      '',
      'export function validateBridgeHandshake(token: string): boolean {',
      '  return verifySessionToken(token);',
      '}',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(repo, 'src/largeService.ts'), largeTs, 'utf8');

    const engine = new ContextEngine();
    const first = engine.buildBundle({
      repositoryRoot: repo,
      taskDescription: 'Audit validateBridgeHandshake in largeService',
      taskType: 'security_review',
      budgetTokens: 16000,
    });

    const paths = first.manifest.files.map((f) => f.relativePath);
    expect(paths).not.toContain('subpkg/generated/out.ts');
    expect(paths).not.toContain('subpkg/scratch.tmp.ts');

    const largeEntry = first.manifest.files.find((f) => f.relativePath === 'src/largeService.ts');
    expect(largeEntry).toBeDefined();
    expect(largeEntry?.sliced).toBe(true);
    expect(largeEntry?.keptLines).toBeLessThan(largeEntry!.lineCount);
    expect(largeEntry?.sha256).toBeTruthy();
    expect(first.promptText).toContain('validateBridgeHandshake');
    expect(first.promptText).toContain('// ... [omitted lines');

    // Follow-up bundle with previousFileHashes deduplicates unchanged files
    const priorHashes = new Map<string, string>();
    for (const f of first.manifest.files) {
      if (f.sha256) {
        priorHashes.set(f.relativePath, f.sha256);
      }
    }

    const second = engine.buildBundle({
      repositoryRoot: repo,
      taskDescription: 'Audit validateBridgeHandshake in largeService',
      taskType: 'security_review',
      budgetTokens: 16000,
      previousFileHashes: priorHashes,
    });

    expect(second.manifest.files.length).toBe(0);
    expect(second.manifest.warnings.some((w) => w.includes('Deduplicated'))).toBe(true);
  });

  it('extracts CommonJS require() via AST while ignoring comments and strings', () => {
    const repo = createTempRepo();
    dirs.push(repo);

    fs.writeFileSync(path.join(repo, 'src/realDep.ts'), 'export const ok = true;\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'src/fakeDep.ts'), 'export const fake = true;\n', 'utf8');
    fs.writeFileSync(
      path.join(repo, 'src/entry.js'),
      [
        "// const ignored = require('./fakeDep');",
        'const text = "require(\'./fakeDep\')";',
        "const used = require('./realDep');",
        'module.exports = { text, used };',
      ].join('\n'),
      'utf8',
    );

    const files = [
      {
        relativePath: 'src/realDep.ts',
        absolutePath: path.join(repo, 'src/realDep.ts'),
        extension: '.ts',
        byteSize: 24,
        lineCount: 1,
        content: 'export const ok = true;\n',
        isTestFile: false,
        isConfigFile: false,
      },
      {
        relativePath: 'src/fakeDep.ts',
        absolutePath: path.join(repo, 'src/fakeDep.ts'),
        extension: '.ts',
        byteSize: 26,
        lineCount: 1,
        content: 'export const fake = true;\n',
        isTestFile: false,
        isConfigFile: false,
      },
      {
        relativePath: 'src/entry.js',
        absolutePath: path.join(repo, 'src/entry.js'),
        extension: '.js',
        byteSize: 140,
        lineCount: 4,
        content: fs.readFileSync(path.join(repo, 'src/entry.js'), 'utf8'),
        isTestFile: false,
        isConfigFile: false,
      },
    ];
    const graph = buildDependencyGraph(files);
    const deps = graph.importsOf.get('src/entry.js') ?? [];
    expect(deps).toContain('src/realDep.ts');
    expect(deps).not.toContain('src/fakeDep.ts');
  });

  it('strictIncludedOnly omits auto-discovered padding files outside includedFiles', () => {
    const repo = createTempRepo();
    dirs.push(repo);

    const engine = new ContextEngine();
    const res = engine.buildBundle({
      repositoryRoot: repo,
      taskDescription: 'Inspect handleAuth and tokenVerifier',
      taskType: 'code_review',
      includedFiles: ['src/tokenVerifier.ts'],
      strictIncludedOnly: true,
      budgetTokens: 32000,
    });

    expect(res.manifest.files.map((f) => f.relativePath)).toEqual(['src/tokenVerifier.ts']);
  });
});
