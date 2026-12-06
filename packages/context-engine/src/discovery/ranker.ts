import path from 'node:path';
import type { TaskType } from '@anti-studio-bridge/shared';
import type { DependencyGraph } from '../dependency/dependency-graph.js';
import type { ScannedFile } from '../scanner/repo-scanner.js';
import { normalizeRelPath } from '../filtering/exclusions.js';

export interface RankedFile {
  file: ScannedFile;
  score: number;
  reasons: string[];
}

const STOP_WORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'that',
  'this',
  'from',
  'into',
  'have',
  'will',
  'your',
  'about',
  'please',
  'check',
  'make',
  'need',
  'code',
  'file',
  'files',
  'task',
  'update',
  'review',
  'add',
  'fix',
]);

export function extractKeywords(taskDescription: string): string[] {
  const tokens = new Set<string>();
  const rawMatches = taskDescription.match(/[A-Za-z0-9_./-]+/g) ?? [];

  for (const raw of rawMatches) {
    const cleaned = raw.replace(/^['"`(]+|['"`.,:;!?)]+$/g, '');
    if (cleaned.length < 3) {
      continue;
    }
    const lower = cleaned.toLowerCase();
    if (!STOP_WORDS.has(lower)) {
      tokens.add(lower);
    }

    // Split camelCase and snake_case / kebab-case into sub-tokens
    const splitParts = cleaned
      .replace(/([a-z])([A-Z])/g, '$1 $2')
      .split(/[_\-./\s]+/)
      .map((s) => s.toLowerCase())
      .filter((s) => s.length >= 3 && !STOP_WORDS.has(s));

    for (const part of splitParts) {
      tokens.add(part);
    }
  }

  return Array.from(tokens);
}

export function rankFiles(params: {
  files: ScannedFile[];
  graph: DependencyGraph;
  taskDescription: string;
  taskType: TaskType;
  includedFiles?: string[];
}): RankedFile[] {
  const { files, graph, taskDescription, taskType } = params;
  const includedSet = new Set((params.includedFiles ?? []).map((p) => normalizeRelPath(p)));
  const keywords = extractKeywords(taskDescription);

  const scoreMap = new Map<string, { file: ScannedFile; score: number; reasons: Set<string> }>();

  for (const file of files) {
    let score = 0;
    const reasons = new Set<string>();
    const relLower = file.relativePath.toLowerCase();
    const baseLower = path.posix.basename(relLower);

    if (includedSet.has(file.relativePath)) {
      score += 1000;
      reasons.add('explicitly included');
    }

    let pathHits = 0;
    let contentHits = 0;
    let symbolHits = 0;
    const symbols = graph.exportedSymbols.get(file.relativePath) ?? [];
    const symbolsLower = symbols.map((s) => s.toLowerCase());
    const contentLower = file.content.toLowerCase();

    for (const kw of keywords) {
      if (relLower.includes(kw)) {
        pathHits += 1;
        score += baseLower.includes(kw) ? 40 : 25;
      }
      if (symbolsLower.some((s) => s.includes(kw))) {
        symbolHits += 1;
        score += 22;
      }
      if (contentLower.includes(kw)) {
        contentHits += 1;
        score += 10;
      }
    }

    if (pathHits > 0) {
      reasons.add(`path match (${pathHits} keyword${pathHits > 1 ? 's' : ''})`);
    }
    if (symbolHits > 0) {
      reasons.add(`symbol match (${symbolHits})`);
    }
    if (contentHits > 0) {
      reasons.add(`content match (${contentHits})`);
    }

    // Task-type heuristics
    const typeScore = computeTaskTypeBoost(file, taskType, reasons);
    score += typeScore;

    // Slight preference for concise, readable source files over huge generated docs
    if (!file.isTestFile && !file.isConfigFile && file.extension !== '.md') {
      score += 4;
    }

    scoreMap.set(file.relativePath, { file, score, reasons });
  }

  // 1-hop dependency / caller / paired-test expansion from top seed files
  const seeds = Array.from(scoreMap.values())
    .filter((entry) => entry.score >= 25)
    .sort((a, b) => b.score - a.score)
    .slice(0, 8);

  for (const seed of seeds) {
    const seedPath = seed.file.relativePath;

    for (const dep of graph.importsOf.get(seedPath) ?? []) {
      const entry = scoreMap.get(dep);
      if (entry) {
        entry.score += 28;
        entry.reasons.add(`imported by ${path.posix.basename(seedPath)}`);
      }
    }

    for (const caller of graph.importedBy.get(seedPath) ?? []) {
      const entry = scoreMap.get(caller);
      if (entry) {
        entry.score += 20;
        entry.reasons.add(`imports ${path.posix.basename(seedPath)}`);
      }
    }

    for (const testPath of graph.pairedTests.get(seedPath) ?? []) {
      const entry = scoreMap.get(testPath);
      if (entry) {
        entry.score += 18;
        entry.reasons.add(`test for ${path.posix.basename(seedPath)}`);
      }
    }
  }

  // Sort deterministically: score desc, then path asc
  return Array.from(scoreMap.values())
    .map((entry) => ({
      file: entry.file,
      score: entry.score,
      reasons: Array.from(entry.reasons),
    }))
    .sort((a, b) => b.score - a.score || a.file.relativePath.localeCompare(b.file.relativePath));
}

function computeTaskTypeBoost(
  file: ScannedFile,
  taskType: TaskType,
  reasons: Set<string>,
): number {
  const rel = file.relativePath.toLowerCase();
  let boost = 0;

  switch (taskType) {
    case 'architecture_review':
      if (rel === 'package.json' || rel === 'tsconfig.json' || rel.endsWith('/index.ts')) {
        boost += 18;
        reasons.add('architecture entrypoint/config');
      }
      if (rel.includes('types') || rel.includes('schema') || rel.includes('server')) {
        boost += 12;
      }
      break;

    case 'security_review':
      if (/auth|security|secret|redact|path|validat|permission|session|patch/i.test(rel)) {
        boost += 24;
        reasons.add('security-relevant module');
      }
      break;

    case 'test_generation':
    case 'debugging':
      if (file.isTestFile) {
        boost += 12;
        reasons.add('existing test context');
      }
      break;

    case 'code_generation':
    case 'refactoring':
    case 'code_review':
      if (/types|schema|interface/i.test(rel)) {
        boost += 10;
      }
      break;

    default:
      break;
  }

  if (file.relativePath === 'package.json' || file.relativePath === 'tsconfig.json') {
    boost += 8;
  }

  return boost;
}
