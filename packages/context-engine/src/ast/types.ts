export type SymbolKind =
  | 'import'
  | 'interface'
  | 'type'
  | 'enum'
  | 'class'
  | 'mixin'
  | 'trait'
  | 'struct'
  | 'method'
  | 'function'
  | 'variable'
  | 'section'
  | 'other';

export type SupportedLanguage =
  | 'typescript'
  | 'javascript'
  | 'dart'
  | 'python'
  | 'go'
  | 'rust'
  | 'markdown'
  | 'json'
  | 'yaml'
  | 'other';

export interface SymbolOutline {
  id: string;
  name: string;
  kind: SymbolKind;
  exported: boolean;
  startLine: number;
  endLine: number;
  signature: string;
  docComment?: string;
  children?: SymbolOutline[];
}

export interface FileOutline {
  relativePath: string;
  extension: string;
  byteSize: number;
  mtimeMs: number;
  lineCount: number;
  language: SupportedLanguage;
  imports: string[];
  exportedSymbols: string[];
  symbols: SymbolOutline[];
  skeletonText?: string;
}

export interface LineInterval {
  start: number;
  end: number;
}

export interface SlicedFileResult {
  formattedContent: string;
  keptLines: number;
  totalLines: number;
  wasSliced: boolean;
  keptIntervals?: LineInterval[];
}
