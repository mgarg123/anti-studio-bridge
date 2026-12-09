export type ErrorCode =
  | 'INVALID_INPUT'
  | 'PATH_TRAVERSAL'
  | 'NOT_FOUND'
  | 'INVALID_STATE_TRANSITION'
  | 'DUPLICATE_SUBMISSION'
  | 'BROWSER_NOT_AVAILABLE'
  | 'AUTH_REQUIRED'
  | 'CHALLENGE_REQUIRED'
  | 'MODEL_NOT_FOUND'
  | 'SETTING_UNAVAILABLE'
  | 'SELECTOR_DRIFT'
  | 'SUBMISSION_FAILED'
  | 'RATE_LIMITED'
  | 'GENERATION_TIMEOUT'
  | 'EXTRACTION_FAILED'
  | 'TASK_CANCELLED'
  | 'INTERNAL_ERROR';

export class AntiStudioBridgeError extends Error {
  public readonly code: ErrorCode;
  public readonly details?: Record<string, unknown>;
  public readonly remediation?: string;

  constructor(
    code: ErrorCode,
    message: string,
    options?: {
      details?: Record<string, unknown>;
      remediation?: string;
      cause?: unknown;
    },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'AntiStudioBridgeError';
    this.code = code;
    this.details = options?.details;
    this.remediation = options?.remediation;
  }

  public toJSON(): Record<string, unknown> {
    return {
      name: this.name,
      code: this.code,
      message: this.message,
      remediation: this.remediation,
      details: this.details,
    };
  }
}

export function toAntiStudioBridgeError(err: unknown, fallbackCode: ErrorCode = 'INTERNAL_ERROR'): AntiStudioBridgeError {
  if (err instanceof AntiStudioBridgeError) {
    return err;
  }
  if (err instanceof Error) {
    return new AntiStudioBridgeError(fallbackCode, err.message, { cause: err });
  }
  return new AntiStudioBridgeError(fallbackCode, String(err));
}
