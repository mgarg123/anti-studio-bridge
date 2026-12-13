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
  'FETCHING_CONTEXT',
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
  THINKING: ['GENERATING', 'SUBMITTING', 'COMPLETED', 'FAILED', 'CANCELLED'],
  GENERATING: ['FETCHING_CONTEXT', 'SUBMITTING', 'COMPLETED', 'FAILED', 'CANCELLED'],
  FETCHING_CONTEXT: ['SUBMITTING', 'COMPLETED', 'FAILED', 'CANCELLED'],
  COMPLETED: [],
  FAILED: ['READY', 'CANCELLED'],
  CANCELLED: [],
};

export const AI_STUDIO_BASE_URL = 'https://aistudio.google.com';
export const AI_STUDIO_PLAYGROUND_URL = 'https://aistudio.google.com/prompts/new_chat';

export const DEFAULT_CHROME_CANDIDATES_MACOS = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Vivaldi.app/Contents/MacOS/Vivaldi',
  '/Applications/Opera.app/Contents/MacOS/Opera',
] as const;

export const DEFAULT_CHROME_CANDIDATES_LINUX = [
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/snap/bin/chromium',
  '/usr/local/bin/google-chrome',
  '/usr/local/bin/chromium',
  '/usr/bin/brave-browser',
  '/usr/bin/brave',
  '/snap/bin/brave',
  '/usr/bin/microsoft-edge',
  '/usr/bin/microsoft-edge-stable',
  '/usr/bin/vivaldi',
  '/usr/bin/opera',
] as const;

export function getWindowsChromeCandidates(
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const roots = [
    env['PROGRAMFILES'],
    env['PROGRAMFILES(X86)'],
    env['LOCALAPPDATA'],
  ].filter((v): v is string => Boolean(v && v.trim().length > 0));

  const suffixes = [
    'Google\\Chrome\\Application\\chrome.exe',
    'Google\\Chrome Beta\\Application\\chrome.exe',
    'Google\\Chrome SxS\\Application\\chrome.exe',
    'Chromium\\Application\\chrome.exe',
    'BraveSoftware\\Brave-Browser\\Application\\brave.exe',
    'Microsoft\\Edge\\Application\\msedge.exe',
    'Vivaldi\\Application\\vivaldi.exe',
    'Programs\\Opera\\opera.exe',
  ];

  const candidates: string[] = [];
  for (const root of roots) {
    for (const suffix of suffixes) {
      candidates.push(`${root.replace(/[\\/]+$/, '')}\\${suffix}`);
    }
  }
  return candidates;
}

export const SUPPORTED_IMAGE_EXTENSIONS = [
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
] as const;

export const MAX_ATTACHMENT_COUNT = 10;
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;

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
