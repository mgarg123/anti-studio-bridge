import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ContextEngine } from '@anti-studio-bridge/context-engine';
import { routeTaskDeterministically } from '@anti-studio-bridge/task-engine';

function createTempRepo(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'anti-studio-tiered-test-'));
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(root, relPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, content, 'utf8');
  }
  return root;
}

function padLines(prefix: string, count: number): string {
  return Array.from({ length: count }, (_, i) => `  // ${prefix} line ${i + 1}`).join('\n');
}

describe('Tiered & explore_first context bundling', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('packs primary TS targets full and 1-hop dependencies as skeletons in tiered mode (explicit includedFiles)', () => {
    const repo = createTempRepo({
      'src/update-service.ts': [
        "import { formatVersionLabel } from './version-helper.js';",
        'export class UpdatePromptService {',
        '  checkUpdate(version: string): string {',
        '    return formatVersionLabel(version);',
        '  }',
        '}',
      ].join('\n'),
      'src/version-helper.ts': [
        'export function formatVersionLabel(version: string): string {',
        padLines('helper body', 60),
        '  return `v${version}`;',
        '}',
        'export function compareSemver(a: string, b: string): number {',
        padLines('compare body', 60),
        '  return a.localeCompare(b);',
        '}',
      ].join('\n'),
      'src/unrelated-settings.ts': [
        'export function renderSettingsPage(): string {',
        padLines('unrelated settings', 80),
        '  return "settings";',
        '}',
      ].join('\n'),
    });
    tempDirs.push(repo);

    const engine = new ContextEngine();
    const result = engine.buildBundle({
      repositoryRoot: repo,
      taskDescription: 'Refactor UpdatePromptService in src/update-service.ts',
      taskType: 'refactoring',
      includedFiles: ['src/update-service.ts'],
      budgetTokens: 64_000,
      contextMode: 'tiered',
    });

    const byPath = new Map(result.deliveredRecords.map((r) => [r.relativePath, r]));
    expect(byPath.get('src/update-service.ts')?.fidelity).toBe('full');
    expect(byPath.get('src/version-helper.ts')?.fidelity).toBe('skeleton');
    expect(byPath.has('src/unrelated-settings.ts')).toBe(false);
    expect(result.promptText).toContain('### File: `src/version-helper.ts`');
    expect(result.promptText).toContain('[SKELETON]');
    expect(result.estimatedTokensSaved).toBeGreaterThan(0);
  });

  it('respects strictIncludedOnly in tiered mode without adding 1-hop skeletons', () => {
    const repo = createTempRepo({
      'src/update-service.ts': [
        "import { formatVersionLabel } from './version-helper.js';",
        'export const run = () => formatVersionLabel("1.0.0");',
      ].join('\n'),
      'src/version-helper.ts': 'export const formatVersionLabel = (v: string) => `v${v}`;',
    });
    tempDirs.push(repo);

    const engine = new ContextEngine();
    const result = engine.buildBundle({
      repositoryRoot: repo,
      taskDescription: 'Refactor update service',
      taskType: 'refactoring',
      includedFiles: ['src/update-service.ts'],
      strictIncludedOnly: true,
      budgetTokens: 64_000,
      contextMode: 'tiered',
    });

    expect(result.deliveredRecords.map((r) => r.relativePath)).toEqual(['src/update-service.ts']);
    expect(result.deliveredRecords[0]?.fidelity).toBe('full');
  });

  it('skeletonizes secondary Dart files with Dart AST outlines and drops low-signal noise in organic tiered mode', () => {
    const repo = createTempRepo({
      'lib/services/update_service.dart': [
        'class UpdateService {',
        '  Future<void> showUpdatePromptDialog() async {',
        padLines('update service impl', 40),
        '  }',
        '}',
      ].join('\n'),
      'lib/pages/update_page.dart': [
        'class _UpdatePromptDialog {',
        '  Widget build(BuildContext context) {',
        padLines('update page dialog impl', 40),
        '    return Container();',
        '  }',
        '}',
      ].join('\n'),
      'lib/widgets/prompt_banner.dart': [
        'class PromptBanner {',
        '  Widget buildPromptBanner() {',
        padLines('banner widget impl', 90),
        '    return Text("prompt dialog banner");',
        '  }',
        '}',
      ].join('\n'),
      'lib/pages/home_page.dart': [
        'class HomePage {',
        '  Widget buildHome() {',
        padLines('home page unrelated', 90),
        '    return Text("home");',
        '  }',
        '}',
      ].join('\n'),
    });
    tempDirs.push(repo);

    const engine = new ContextEngine();
    const tiered = engine.buildBundle({
      repositoryRoot: repo,
      taskDescription:
        'Refactor _UpdatePromptDialog in lib/services/update_service.dart and lib/pages/update_page.dart',
      taskType: 'refactoring',
      budgetTokens: 64_000,
      contextMode: 'tiered',
    });

    const full = engine.buildBundle({
      repositoryRoot: repo,
      taskDescription:
        'Refactor _UpdatePromptDialog in lib/services/update_service.dart and lib/pages/update_page.dart',
      taskType: 'refactoring',
      budgetTokens: 64_000,
      contextMode: 'full',
    });

    const byPath = new Map(tiered.deliveredRecords.map((r) => [r.relativePath, r]));
    expect(['full', 'sliced']).toContain(byPath.get('lib/services/update_service.dart')?.fidelity);
    expect(['full', 'sliced']).toContain(byPath.get('lib/pages/update_page.dart')?.fidelity);
    expect(byPath.get('lib/widgets/prompt_banner.dart')?.fidelity).toBe('skeleton');
    expect(tiered.promptText).toContain('class PromptBanner');
    expect(tiered.manifest.estimatedTokens).toBeLessThan(full.manifest.estimatedTokens);
  });

  it('packs only Repo Map + lightweight skeletons on Round 1 in explore_first mode', () => {
    const repo = createTempRepo({
      'src/alpha.ts': [
        'export class AlphaService {',
        '  computeAlpha(): number {',
        padLines('alpha implementation', 120),
        '    return 1;',
        '  }',
        '}',
      ].join('\n'),
      'src/beta.ts': [
        'export class BetaService {',
        '  computeBeta(): number {',
        padLines('beta implementation', 120),
        '    return 2;',
        '  }',
        '}',
      ].join('\n'),
      'src/gamma.ts': [
        'export class GammaService {',
        '  computeGamma(): number {',
        padLines('gamma implementation', 120),
        '    return 3;',
        '  }',
        '}',
      ].join('\n'),
    });
    tempDirs.push(repo);

    const engine = new ContextEngine();
    const explore = engine.buildBundle({
      repositoryRoot: repo,
      taskDescription: 'Explore AlphaService, BetaService, and GammaService architecture',
      taskType: 'architecture_review',
      budgetTokens: 64_000,
      contextMode: 'explore_first',
    });

    const full = engine.buildBundle({
      repositoryRoot: repo,
      taskDescription: 'Explore AlphaService, BetaService, and GammaService architecture',
      taskType: 'architecture_review',
      budgetTokens: 64_000,
      contextMode: 'full',
    });

    expect(explore.deliveredRecords.length).toBeGreaterThan(0);
    expect(explore.deliveredRecords.every((r) => r.fidelity === 'skeleton')).toBe(true);
    expect(explore.promptText).toContain('## Repository Map');
    expect(explore.promptText).toContain('[SKELETON]');
    expect(explore.manifest.estimatedTokens).toBeLessThan(full.manifest.estimatedTokens);
    expect(explore.manifest.estimatedTokens).toBeLessThan(10_000);
  });
});

describe('Adaptive task-scoped router budgets', () => {
  it('assigns tighter 24k budgets for focused refactoring, debugging, and code_generation tasks', () => {
    const focusedRefactor = routeTaskDeterministically({
      taskType: 'refactoring',
      taskDescription: 'Refactor _UpdatePromptDialog layout',
      includedFiles: ['lib/services/update_service.dart', 'lib/pages/update_page.dart'],
    });
    expect(focusedRefactor.recommendedContextBudget).toBe(24_000);
    expect(focusedRefactor.recommendedPreset).toBe('Balanced');
    expect(focusedRefactor.recommendedThinkingLevel).toBe('Medium');

    const symbolScopedDebug = routeTaskDeterministically({
      taskType: 'debugging',
      taskDescription: 'Fix null check in dialog dismiss handler',
      focusSymbols: ['_UpdatePromptDialog'],
    });
    expect(symbolScopedDebug.recommendedContextBudget).toBe(24_000);

    const inlinePathCodeGen = routeTaskDeterministically({
      taskType: 'code_generation',
      taskDescription: 'Add retry button to lib/pages/update_page.dart',
    });
    expect(inlinePathCodeGen.recommendedContextBudget).toBe(24_000);
  });

  it('uses 32k default for unfocused implementation tasks and 48k-64k for broad reviews', () => {
    const unfocusedRefactor = routeTaskDeterministically({
      taskType: 'refactoring',
      taskDescription: 'Clean up dialog styling helpers',
    });
    expect(unfocusedRefactor.recommendedContextBudget).toBe(32_000);

    const broadArch = routeTaskDeterministically({
      taskType: 'architecture_review',
      taskDescription: 'Evaluate package boundaries across the system',
    });
    expect(broadArch.recommendedContextBudget).toBe(64_000);
    expect(broadArch.recommendedThinkingLevel).toBe('High');

    const focusedArch = routeTaskDeterministically({
      taskType: 'architecture_review',
      taskDescription: 'Review bundler boundary',
      includedFiles: ['packages/context-engine/src/packaging/bundler.ts'],
    });
    expect(focusedArch.recommendedContextBudget).toBe(48_000);

    const broadSecurity = routeTaskDeterministically({
      taskType: 'security_review',
      taskDescription: 'Audit authentication and token handling',
    });
    expect(broadSecurity.recommendedContextBudget).toBe(64_000);
  });

  it('escalates broad or high-complexity debugging tasks to 48k and High thinking', () => {
    const complexDebug = routeTaskDeterministically({
      taskType: 'debugging',
      taskDescription: 'Fix concurrency race condition in browser lock',
    });
    expect(complexDebug.recommendedContextBudget).toBe(48_000);
    expect(complexDebug.recommendedPreset).toBe('Best Quality');
    expect(complexDebug.recommendedThinkingLevel).toBe('High');
  });
});
