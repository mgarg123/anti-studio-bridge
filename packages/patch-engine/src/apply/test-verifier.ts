import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { AntiStudioBridgeError } from '@anti-studio-bridge/shared';

const execFileAsync = promisify(execFile);

export interface VerifyPatchTestsOptions {
  repositoryRoot: string;
  npmScript?: string;
  timeoutMs?: number;
}

export interface VerifyPatchTestsResult {
  passed: boolean;
  command: string;
  exitCode: number;
  durationMs: number;
  summary: string;
  tailOutput: string;
}

export async function runPostPatchVerification(
  options: VerifyPatchTestsOptions,
): Promise<VerifyPatchTestsResult> {
  const resolvedRoot = path.resolve(options.repositoryRoot);
  if (!fs.existsSync(resolvedRoot) || !fs.statSync(resolvedRoot).isDirectory()) {
    throw new AntiStudioBridgeError(
      'NOT_FOUND',
      `Repository root does not exist: ${options.repositoryRoot}`,
    );
  }

  const resolvedCmd = detectVerificationCommand(resolvedRoot, options.npmScript);
  const startedAt = Date.now();

  try {
    const { stdout, stderr } = await execFileAsync(resolvedCmd.cmd, resolvedCmd.args, {
      cwd: resolvedRoot,
      timeout: options.timeoutMs ?? 120_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    const combined = `${stdout}\n${stderr}`.trim();
    const durationMs = Date.now() - startedAt;
    return {
      passed: true,
      command: `${resolvedCmd.cmd} ${resolvedCmd.args.join(' ')}`,
      exitCode: 0,
      durationMs,
      summary: `Verification passed in ${durationMs}ms.`,
      tailOutput: summarizeCommandOutput(combined, true),
    };
  } catch (err) {
    const execErr = err as {
      code?: number | string;
      stdout?: string;
      stderr?: string;
      message?: string;
    };
    const combined = `${execErr.stdout ?? ''}\n${execErr.stderr ?? ''}`.trim() || (execErr.message ?? 'Test run failed');
    const durationMs = Date.now() - startedAt;
    const exitCode = typeof execErr.code === 'number' ? execErr.code : 1;
    return {
      passed: false,
      command: `${resolvedCmd.cmd} ${resolvedCmd.args.join(' ')}`,
      exitCode,
      durationMs,
      summary: `Verification failed (exit ${exitCode}) in ${durationMs}ms.`,
      tailOutput: summarizeCommandOutput(combined, false),
    };
  }
}

function detectVerificationCommand(
  repoRoot: string,
  npmScript?: string,
): { cmd: string; args: string[] } {
  if (npmScript) {
    if (!/^[a-zA-Z0-9:_-]+$/.test(npmScript)) {
      throw new AntiStudioBridgeError(
        'INVALID_INPUT',
        `Invalid npm script name "${npmScript}". Only alphanumeric, ':', '_', and '-' are allowed.`,
      );
    }
    const pkgPath = path.join(repoRoot, 'package.json');
    if (!fs.existsSync(pkgPath)) {
      throw new AntiStudioBridgeError('NOT_FOUND', `No package.json found at ${repoRoot}`);
    }
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
      scripts?: Record<string, string>;
    };
    if (!pkg.scripts || !pkg.scripts[npmScript]) {
      throw new AntiStudioBridgeError(
        'NOT_FOUND',
        `npm script "${npmScript}" is not defined in ${pkgPath}.`,
      );
    }
    return { cmd: 'npm', args: ['run', npmScript] };
  }

  const pkgPath = path.join(repoRoot, 'package.json');
  if (fs.existsSync(pkgPath)) {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
      scripts?: Record<string, string>;
    };
    if (pkg.scripts?.['test']) {
      return { cmd: 'npm', args: ['test'] };
    }
    if (pkg.scripts?.['typecheck']) {
      return { cmd: 'npm', args: ['run', 'typecheck'] };
    }
  }

  if (fs.existsSync(path.join(repoRoot, 'Cargo.toml'))) {
    return { cmd: 'cargo', args: ['test'] };
  }
  if (fs.existsSync(path.join(repoRoot, 'go.mod'))) {
    return { cmd: 'go', args: ['test', './...'] };
  }
  if (
    fs.existsSync(path.join(repoRoot, 'pyproject.toml')) ||
    fs.existsSync(path.join(repoRoot, 'pytest.ini'))
  ) {
    return { cmd: 'pytest', args: ['-q'] };
  }

  throw new AntiStudioBridgeError(
    'NOT_FOUND',
    `Could not auto-detect a test runner in ${repoRoot}. Specify npm_script explicitly.`,
  );
}

function summarizeCommandOutput(raw: string, passed: boolean): string {
  const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (passed) {
    const tail = lines.slice(-12).join('\n');
    return tail.length <= 1200 ? tail : tail.slice(-1200);
  }

  const failureLines = lines.filter((l) =>
    /FAIL|ERROR|AssertionError|Expected|Received|✕|×|error TS\d+/i.test(l),
  );
  const selected = failureLines.length > 0 ? failureLines.slice(0, 20) : lines.slice(-20);
  const text = selected.join('\n');
  return text.length <= 1500 ? text : `${text.slice(0, 1497)}...`;
}
