import type { TaskStatus, TaskType, ThinkingLevel } from '../constants/index.js';

export type BrowserAuthState =
  | 'authenticated'
  | 'login_required'
  | 'challenge_required'
  | 'unavailable'
  | 'unknown';

export type BrowserPageState =
  | 'not_launched'
  | 'navigating'
  | 'playground_ready'
  | 'login_required'
  | 'challenge_required'
  | 'generating'
  | 'error';

export interface DiscoveredModel {
  /** Visible display name in AI Studio UI */
  name: string;
  /** Optional model identifier/subtitle if visible in the selector UI */
  identifier?: string;
  /** Optional description extracted from UI */
  description?: string;
  /** Whether this model is currently selected in the UI */
  selected?: boolean;
}

export type ToolKey =
  | 'structuredOutputs'
  | 'codeExecution'
  | 'functionCalling'
  | 'googleSearchGrounding'
  | 'urlContext';

export interface ToolToggles {
  structuredOutputs?: boolean;
  codeExecution?: boolean;
  functionCalling?: boolean;
  googleSearchGrounding?: boolean;
  urlContext?: boolean;
}

export interface AdvancedRunSettings {
  temperature?: number;
  maxOutputTokens?: number;
  stopSequences?: string[];
  mediaResolution?: string;
  safetySettings?: Record<string, string>;
}

export interface RunSettings {
  selectedModel: string | null;
  thinkingLevel: ThinkingLevel | null;
  systemProfileId: string | null;
  customSystemInstructions: string | null;
  presetName: string | null;
  tools: ToolToggles;
  advanced: AdvancedRunSettings;
}

export interface SystemInstructionProfile {
  id: string;
  name: string;
  description: string;
  instructions: string;
  builtIn: boolean;
  customized?: boolean;
}

export interface ConfigurationPreset {
  name: string;
  description: string;
  preferredModel?: string | null;
  thinkingLevel: ThinkingLevel | null;
  systemProfileId?: string | null;
  tools: ToolToggles;
  advanced?: AdvancedRunSettings;
  builtIn: boolean;
}

export interface DiscoveredToolCapability {
  available: boolean;
  enabled: boolean;
}

export interface DiscoveredRunSettings {
  selectedModel: string | null;
  thinkingLevel: string | null;
  availableThinkingLevels: string[];
  tools: Record<ToolKey, DiscoveredToolCapability>;
  advanced: {
    mediaResolution: { available: boolean; current: string | null; options: string[] };
    maxOutputTokens: { available: boolean; current: number | null };
    stopSequences: { available: boolean };
    safetySettings: { available: boolean };
    temperature: { available: boolean; current: number | null };
  };
  discoveredAt: string;
}

export interface ContextFileEntry {
  relativePath: string;
  lineCount: number;
  byteSize: number;
  estimatedTokens: number;
  reason: string;
  sliced?: boolean;
  keptLines?: number;
  sha256?: string;
}

export interface ContextManifest {
  repositoryRoot: string;
  taskType: TaskType;
  budgetTokens: number;
  estimatedTokens: number;
  tokenCountNote: 'estimated';
  files: ContextFileEntry[];
  warnings: string[];
  generatedAt: string;
}

export interface TaskError {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

export interface TaskRecord {
  id: string;
  taskType: TaskType;
  title: string;
  description: string;
  repositoryRoot: string | null;
  status: TaskStatus;
  selectedModel: string | null;
  thinkingLevel: ThinkingLevel | null;
  presetName: string | null;
  systemProfileId: string | null;
  promptPath: string;
  contextManifestPath: string | null;
  contextSummaryPath: string | null;
  attachments: string[];
  referenceUrls?: string[];
  mediaResolution?: string | null;
  contextBundlePath?: string | null;
  resultPath: string | null;
  patchPath: string | null;
  previousTaskId: string | null;
  chatUrl: string | null;
  submissionHash: string | null;
  error: TaskError | null;
  createdAt: string;
  updatedAt: string;
  submittedAt: string | null;
  completedAt: string | null;
}

export interface AppliedBrowserSettings {
  selectedModel: string | null;
  thinkingLevel: ThinkingLevel | null;
  availableThinkingLevels: string[];
  systemInstructionsApplied: boolean;
  toolsApplied: Partial<Record<ToolKey, boolean>>;
  advancedApplied: {
    mediaResolution?: string | null;
    maxOutputTokens?: number | null;
    stopSequences?: string[];
    safetySettingsApplied?: boolean;
    temperature?: number | null;
  };
  warnings: string[];
  extractionSource?: ExtractionSource;
}

export type ExtractionSource = 'clipboard_markdown' | 'dom_fallback';

export type GenerationFinishReason =
  | 'STOP'
  | 'MAX_TOKENS'
  | 'SAFETY'
  | 'RECITATION'
  | 'OTHER';

export interface GenerationResult {
  taskId: string;
  modelUsed: string | null;
  thinkingLevel: ThinkingLevel | null;
  responseText: string;
  thinkingText: string | null;
  durationMs: number;
  appliedSettings: AppliedBrowserSettings;
  extractedAt: string;
  actualTokens?: number | null;
  tokenDelta?: number | null;
  chatUrl?: string | null;
  finishReason?: GenerationFinishReason;
  continuationCount?: number;
  extractionSource?: ExtractionSource;
}

export interface BrowserHealthStatus {
  browserLaunched: boolean;
  chromeExecutablePath: string | null;
  profileDir: string;
  currentUrl: string | null;
  authState: BrowserAuthState;
  pageState: BrowserPageState;
  selectedModel: string | null;
  availableThinkingLevels: string[];
  diagnosticMessage?: string;
}
