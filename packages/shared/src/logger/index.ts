import pino, { type Logger } from 'pino';
import { SECRET_REDACT_PATHS } from '../constants/index.js';

const SENSITIVE_STRING_PATTERNS: readonly RegExp[] = [
  /(Bearer\s+)[A-Za-z0-9\-._~+/]+=*/gi,
  /(AIza[0-9A-Za-z\-_]{20,})/g,
  /(sk-[A-Za-z0-9]{16,})/g,
  /((?:cookie|set-cookie|authorization|x-api-key)\s*[:=]\s*)([^\r\n;]+)/gi,
];

export function redactSensitiveText(input: string): string {
  let output = input;
  for (const pattern of SENSITIVE_STRING_PATTERNS) {
    output = output.replace(pattern, (_match, prefix?: string) => {
      if (prefix && prefix.length > 0 && !prefix.startsWith('AIza') && !prefix.startsWith('sk-')) {
        return `${prefix}[REDACTED]`;
      }
      return '[REDACTED]';
    });
  }
  return output;
}

export function createLogger(name: string): Logger {
  const level = process.env['ANTI_STUDIO_LOG_LEVEL'] ?? 'info';
  // Always write to fd 2 (stderr) so MCP stdio stdout JSON-RPC is never polluted.
  const destination = pino.destination({ fd: 2, sync: false });

  return pino(
    {
      name,
      level,
      redact: {
        paths: [...SECRET_REDACT_PATHS],
        censor: '[REDACTED]',
      },
      hooks: {
        logMethod(inputArgs, method) {
          const sanitized = inputArgs.map((arg) =>
            typeof arg === 'string' ? redactSensitiveText(arg) : arg,
          );
          return method.apply(this, sanitized as Parameters<typeof method>);
        },
      },
    },
    destination,
  );
}
