export const TASK_TYPES = [
  'code_review',
  'architecture_review',
  'implementation_plan',
  'code_generation',
  'debugging',
  'refactoring',
  'test_generation',
  'security_review',
  'performance_review',
  'general_question',
] as const;

export type TaskType = (typeof TASK_TYPES)[number];

export const TASK_STATUSES = [
  'CREATED',
  'PREPARING_CONTEXT',
  'READY',
  'SUBMITTING',
  'THINKING',
  'GENERATING',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
] as const;

export type TaskStatus = (typeof TASK_STATUSES)[number];

export const THINKING_LEVELS = [
  'Low',
  'Medium',
  'High',
  'Extra High',
] as const;

export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export const VALID_TASK_TRANSITIONS: Record<TaskStatus, readonly TaskStatus[]> = {
  CREATED: ['PREPARING_CONTEXT', 'READY', 'FAILED', 'CANCELLED'],
  PREPARING_CONTEXT: ['READY', 'FAILED', 'CANCELLED'],
  READY: ['SUBMITTING', 'FAILED', 'CANCELLED'],
  SUBMITTING: ['THINKING', 'GENERATING', 'COMPLETED', 'FAILED', 'CANCELLED'],
  THINKING: ['GENERATING', 'COMPLETED', 'FAILED', 'CANCELLED'],
  GENERATING: ['COMPLETED', 'FAILED', 'CANCELLED'],
  COMPLETED: [],
  FAILED: ['READY', 'CANCELLED'],
  CANCELLED: [],
};

export const AI_STUDIO_BASE_URL = 'https://aistudio.google.com';
export const AI_STUDIO_PLAYGROUND_URL = 'https://aistudio.google.com/prompts/new_chat';

export const DEFAULT_MACOS_CHROME_PATH =
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

export const DEFAULT_CHROME_CANDIDATES_MACOS = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
] as const;

export const SECRET_REDACT_PATHS = [
  'password',
  'token',
  'accessToken',
  'refreshToken',
  'cookie',
  'cookies',
  'authorization',
  'apiKey',
  'secret',
  '*.password',
  '*.token',
  '*.cookie',
  '*.cookies',
  '*.authorization',
  '*.apiKey',
  '*.secret',
] as const;
