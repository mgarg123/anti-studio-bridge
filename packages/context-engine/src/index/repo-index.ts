import path from 'node:path';
import { extractFileOutline } from '../ast/generic-extractor.js';
import { renderFileSkeleton, type SkeletonizeOptions } from '../ast/skeletonizer.js';
import type { FileOutline } from '../ast/types.js';
import type { ScannedFile } from '../scanner/repo-scanner.js';

export interface RepositoryIndexStats {
  hits: number;
  misses: number;
  size: number;
}

const MAX_CACHED_REPOS = 8;
const sharedRepoIndexes = new Map<string, RepositoryIndex>();

export class RepositoryIndex {
  private readonly outlines = new Map<string, FileOutline>();
  private hits = 0;
  private misses = 0;

  constructor(public readonly repositoryRoot: string) {}

  public indexFiles(files: ScannedFile[]): Map<string, FileOutline> {
    const activePaths = new Set<string>();
    const result = new Map<string, FileOutline>();

    for (const file of files) {
      activePaths.add(file.relativePath);
      const cached = this.outlines.get(file.relativePath);
      const fileMtime = file.mtimeMs;

      if (
        cached &&
        fileMtime !== undefined &&
        fileMtime > 0 &&
        cached.mtimeMs === fileMtime &&
        cached.byteSize === file.byteSize &&
        cached.lineCount === file.lineCount
      ) {
        this.hits += 1;
        result.set(file.relativePath, cached);
        continue;
      }

      this.misses += 1;
      const outline = extractFileOutline({
        relativePath: file.relativePath,
        extension: file.extension,
        byteSize: file.byteSize,
        mtimeMs: fileMtime ?? 0,
        content: file.content,
      });
      this.outlines.set(file.relativePath, outline);
      result.set(file.relativePath, outline);
    }

    // Prune entries for deleted/excluded files
    for (const existingPath of this.outlines.keys()) {
      if (!activePaths.has(existingPath)) {
        this.outlines.delete(existingPath);
      }
    }

    return result;
  }

  public getOutline(relativePath: string): FileOutline | undefined {
    return this.outlines.get(relativePath);
  }

  public getOrBuildOutline(file: ScannedFile): FileOutline {
    const cached = this.outlines.get(file.relativePath);
    if (
      cached &&
      file.mtimeMs !== undefined &&
      file.mtimeMs > 0 &&
      cached.mtimeMs === file.mtimeMs &&
      cached.byteSize === file.byteSize &&
      cached.lineCount === file.lineCount
    ) {
      this.hits += 1;
      return cached;
    }
    this.misses += 1;
    const outline = extractFileOutline({
      relativePath: file.relativePath,
      extension: file.extension,
      byteSize: file.byteSize,
      mtimeMs: file.mtimeMs ?? 0,
      content: file.content,
    });
    this.outlines.set(file.relativePath, outline);
    return outline;
  }

  public getSkeleton(
    file: ScannedFile,
    sanitizedContent?: string,
    options?: SkeletonizeOptions,
  ): string {
    const outline = this.getOrBuildOutline(file);
    const content = sanitizedContent ?? file.content;
    // Cache default skeleton when using unmodified content and default options
    if (!options && content === file.content && outline.skeletonText !== undefined) {
      return outline.skeletonText;
    }
    const skeleton = renderFileSkeleton(outline, content, options);
    if (!options && content === file.content) {
      outline.skeletonText = skeleton;
    }
    return skeleton;
  }

  public getStats(): RepositoryIndexStats {
    return {
      hits: this.hits,
      misses: this.misses,
      size: this.outlines.size,
    };
  }

  public clear(): void {
    this.outlines.clear();
    this.hits = 0;
    this.misses = 0;
  }
}

export function getSharedRepositoryIndex(repositoryRoot: string): RepositoryIndex {
  const key = path.resolve(repositoryRoot);
  const existing = sharedRepoIndexes.get(key);
  if (existing) {
    // Refresh LRU order
    sharedRepoIndexes.delete(key);
    sharedRepoIndexes.set(key, existing);
    return existing;
  }

  if (sharedRepoIndexes.size >= MAX_CACHED_REPOS) {
    const oldestKey = sharedRepoIndexes.keys().next().value;
    if (oldestKey !== undefined) {
      sharedRepoIndexes.delete(oldestKey);
    }
  }

  const created = new RepositoryIndex(key);
  sharedRepoIndexes.set(key, created);
  return created;
}

export function clearRepositoryIndexCache(): void {
  sharedRepoIndexes.clear();
}
