import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

export interface ExclusionsConfig {
  excludedDirectories: string[];
  excludedFiles: string[];
  excludedExtensions: string[];
}

const ExclusionsConfigSchema = z.object({
  excludedDirectories: z.array(z.string()),
  excludedFiles: z.array(z.string()),
  excludedExtensions: z.array(z.string()),
});

const DEFAULT_EXCLUSIONS: ExclusionsConfig = {
  excludedDirectories: [
    'node_modules',
    '.git',
    'dist',
    'build',
    'out',
    'coverage',
    '.next',
    '.nuxt',
    '.turbo',
    '.cache',
    'data/browser-profile',
  ],
  excludedFiles: [
    '.env',
    '.env.*',
    '*.pem',
    '*.key',
    '*.p12',
    '*.pfx',
    '*.crt',
    '*.cer',
    'id_rsa',
    'id_ed25519',
    '*credentials*.json',
    '*secrets*.json',
    'package-lock.json',
    'yarn.lock',
    'pnpm-lock.yaml',
  ],
  excludedExtensions: [
    '.png',
    '.jpg',
    '.jpeg',
    '.gif',
    '.webp',
    '.ico',
    '.woff',
    '.woff2',
    '.ttf',
    '.eot',
    '.zip',
    '.tar',
    '.gz',
    '.pdf',
    '.sqlite',
    '.db',
  ],
};

const PRIVATE_KEY_CONTENT_PATTERN = /-----BEGIN\s+(?:RSA\s+|EC\s+|DSA\s+|OPENSSH\s+)?PRIVATE\s+KEY-----/;

export function loadExclusionsConfig(configDir?: string): ExclusionsConfig {
  if (!configDir) {
    return DEFAULT_EXCLUSIONS;
  }
  const filePath = path.join(configDir, 'exclusions.json');
  if (!fs.existsSync(filePath)) {
    return DEFAULT_EXCLUSIONS;
  }
  const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
  return ExclusionsConfigSchema.parse(raw);
}

export interface GitignoreRule {
  negated: boolean;
  dirOnly: boolean;
  anchored: boolean;
  regex: RegExp;
  baseDir: string;
}

export function parseGitignore(content: string, baseDir = ''): GitignoreRule[] {
  const normalizedBase = normalizeRelPath(baseDir);
  const rules: GitignoreRule[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }

    let pattern = trimmed;
    let negated = false;
    if (pattern.startsWith('!')) {
      negated = true;
      pattern = pattern.slice(1);
    }

    const dirOnly = pattern.endsWith('/');
    if (dirOnly) {
      pattern = pattern.slice(0, -1);
    }

    const anchored = pattern.startsWith('/');
    if (anchored) {
      pattern = pattern.slice(1);
    }

    if (!pattern) {
      continue;
    }

    const regex = globToRegExp(pattern, anchored || pattern.includes('/'));
    rules.push({
      negated,
      dirOnly,
      anchored,
      regex,
      baseDir: normalizedBase,
    });
  }
  return rules;
}

export function globToRegExp(glob: string, matchFullPath: boolean): RegExp {
  let regexStr = '';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i]!;
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        if (glob[i + 2] === '/') {
          regexStr += '(?:.*/)?';
          i += 2;
        } else {
          regexStr += '.*';
          i += 1;
        }
      } else {
        regexStr += '[^/]*';
      }
    } else if (ch === '?') {
      regexStr += '[^/]';
    } else if ('\\^$.|+()[]{}'.includes(ch)) {
      regexStr += `\\${ch}`;
    } else {
      regexStr += ch;
    }
  }

  if (matchFullPath) {
    return new RegExp(`^${regexStr}(?:/.*)?$`);
  }
  return new RegExp(`(?:^|/)${regexStr}(?:/.*)?$`);
}

export class PathFilter {
  private readonly excludedDirSet: Set<string>;
  private readonly excludedFileMatchers: RegExp[];
  private readonly excludedExtSet: Set<string>;
  private readonly userExcludedMatchers: RegExp[];
  private readonly gitignoreRulesByDir = new Map<string, GitignoreRule[]>();

  constructor(
    private readonly repositoryRoot: string,
    exclusions: ExclusionsConfig,
    userExcludedPaths: string[] = [],
  ) {
    this.excludedDirSet = new Set(
      exclusions.excludedDirectories.map((d) => normalizeRelPath(d)),
    );
    this.excludedFileMatchers = exclusions.excludedFiles.map((pattern) =>
      globToRegExp(pattern, pattern.includes('/')),
    );
    this.excludedExtSet = new Set(
      exclusions.excludedExtensions.map((ext) => ext.toLowerCase()),
    );
    this.userExcludedMatchers = userExcludedPaths
      .map((p) => normalizeRelPath(p))
      .filter(Boolean)
      .map((p) => globToRegExp(p, true));

    this.loadRootIgnoreFiles();
  }

  private loadRootIgnoreFiles(): void {
    const rootRules: GitignoreRule[] = [];
    const gitExcludePath = path.join(this.repositoryRoot, '.git', 'info', 'exclude');
    if (fs.existsSync(gitExcludePath)) {
      rootRules.push(...parseGitignore(fs.readFileSync(gitExcludePath, 'utf8'), ''));
    }
    const rootGitignorePath = path.join(this.repositoryRoot, '.gitignore');
    if (fs.existsSync(rootGitignorePath)) {
      rootRules.push(...parseGitignore(fs.readFileSync(rootGitignorePath, 'utf8'), ''));
    }
    this.gitignoreRulesByDir.set('', rootRules);
  }

  /**
   * Registers a nested .gitignore file scoped to relativeDirPath during repository traversal.
   */
  public loadDirectoryGitignore(relativeDirPath: string): void {
    const relDir = normalizeRelPath(relativeDirPath);
    if (!relDir || this.gitignoreRulesByDir.has(relDir)) {
      return;
    }
    const gitignorePath = path.join(this.repositoryRoot, relDir, '.gitignore');
    if (fs.existsSync(gitignorePath)) {
      this.gitignoreRulesByDir.set(
        relDir,
        parseGitignore(fs.readFileSync(gitignorePath, 'utf8'), relDir),
      );
    }
  }

  public isExcludedDirectory(relativeDirPath: string): boolean {
    const rel = normalizeRelPath(relativeDirPath);
    if (!rel) {
      return false;
    }
    const baseName = path.posix.basename(rel);
    if (this.excludedDirSet.has(baseName) || this.excludedDirSet.has(rel)) {
      return true;
    }
    if (this.matchesUserExclusion(rel)) {
      return true;
    }
    return this.matchesGitignoreHierarchy(rel, true);
  }

  public isSecretOrExcludedFile(relativeFilePath: string): boolean {
    const rel = normalizeRelPath(relativeFilePath);
    const baseName = path.posix.basename(rel);
    const ext = path.posix.extname(rel).toLowerCase();

    if (this.excludedExtSet.has(ext)) {
      return true;
    }
    if (this.excludedFileMatchers.some((re) => re.test(rel) || re.test(baseName))) {
      return true;
    }
    if (this.matchesUserExclusion(rel)) {
      return true;
    }
    return this.matchesGitignoreHierarchy(rel, false);
  }

  public isSecretContent(content: string): boolean {
    return PRIVATE_KEY_CONTENT_PATTERN.test(content);
  }

  private matchesUserExclusion(rel: string): boolean {
    return this.userExcludedMatchers.some((re) => re.test(rel));
  }

  private matchesGitignoreHierarchy(rel: string, isDir: boolean): boolean {
    // Evaluate rules from root -> parent -> deepest matching directory
    const ancestorDirs = collectAncestorDirs(rel);
    let ignored = false;

    for (const dir of ancestorDirs) {
      const rules = this.gitignoreRulesByDir.get(dir);
      if (!rules || rules.length === 0) {
        continue;
      }
      const scopedRel = dir === '' ? rel : rel.slice(dir.length + 1);
      if (!scopedRel) {
        continue;
      }
      for (const rule of rules) {
        if (rule.dirOnly && !isDir) {
          continue;
        }
        if (rule.regex.test(scopedRel)) {
          ignored = !rule.negated;
        }
      }
    }
    return ignored;
  }
}

function collectAncestorDirs(relPath: string): string[] {
  const dirs = [''];
  const parts = relPath.split('/');
  let acc = '';
  for (let i = 0; i < parts.length - 1; i++) {
    acc = acc ? `${acc}/${parts[i]}` : parts[i]!;
    dirs.push(acc);
  }
  return dirs;
}

export function normalizeRelPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}
