import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { AntiStudioBridgeError, resolveSafeSubpath, type VerifyPatchRunner } from '@anti-studio-bridge/shared';

const execFileAsync = promisify(execFile);

export interface VerifyPatchTestsOptions {
  repositoryRoot: string;
  runner?: VerifyPatchRunner;
  npmScript?: string;
  testPaths?: string[];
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

  const resolvedCmd = resolveVerificationCommand(resolvedRoot, options.runner, options.npmScript);
  if (options.testPaths && options.testPaths.length > 0) {
    const safePaths = options.testPaths.map((p) => {
      if (p.startsWith('-')) {
        throw new AntiStudioBridgeError('INVALID_INPUT', `Invalid test path: ${p}`);
      }
      return path.relative(resolvedRoot, resolveSafeSubpath(resolvedRoot, p));
    });
    const args =
      resolvedCmd.cmd === 'npm' ? [...resolvedCmd.args, '--', ...safePaths] : [...resolvedCmd.args, ...safePaths];
    resolvedCmd.args = args;
  }
  const startedAt = Date.now();

  try {
    const isWindowsPkgMgr =
      process.platform === 'win32' &&
      ['npm', 'npx', 'pnpm', 'yarn'].includes(resolvedCmd.cmd);
    const { stdout, stderr } = await execFileAsync(resolvedCmd.cmd, resolvedCmd.args, {
      cwd: resolvedRoot,
      timeout: options.timeoutMs ?? 120_000,
      maxBuffer: 4 * 1024 * 1024,
      shell: isWindowsPkgMgr,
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

const STATIC_RUNNER_COMMANDS: Record<
  Exclude<VerifyPatchRunner, 'auto' | 'npm_script'>,
  { cmd: string; args: string[] }
> = {
  npm_test: { cmd: 'npm', args: ['test'] },
  npm_typecheck: { cmd: 'npm', args: ['run', 'typecheck'] },
  flutter_analyze: { cmd: 'flutter', args: ['analyze', '--no-fatal-infos'] },
  flutter_test: { cmd: 'flutter', args: ['test'] },
  dart_analyze: { cmd: 'dart', args: ['analyze'] },
  dart_test: { cmd: 'dart', args: ['test'] },
  cargo_test: { cmd: 'cargo', args: ['test'] },
  go_test: { cmd: 'go', args: ['test', './...'] },
  pytest: { cmd: 'pytest', args: ['-q'] },
};

function resolveNpmScriptCommand(repoRoot: string, npmScript: string): { cmd: string; args: string[] } {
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

export function resolveVerificationCommand(
  repoRoot: string,
  runner: VerifyPatchRunner = 'auto',
  npmScript?: string,
): { cmd: string; args: string[] } {
  if (npmScript) {
    if (runner !== 'auto' && runner !== 'npm_script') {
      throw new AntiStudioBridgeError(
        'INVALID_INPUT',
        `Cannot combine runner "${runner}" with npm_script "${npmScript}". Use runner "npm_script" or omit runner.`,
      );
    }
    return resolveNpmScriptCommand(repoRoot, npmScript);
  }

  if (runner === 'npm_script') {
    throw new AntiStudioBridgeError(
      'INVALID_INPUT',
      'runner "npm_script" requires npm_script to be provided.',
    );
  }

  if (runner !== 'auto') {
    return STATIC_RUNNER_COMMANDS[runner];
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

  const pubspecPath = path.join(repoRoot, 'pubspec.yaml');
  if (fs.existsSync(pubspecPath)) {
    const pubspec = fs.readFileSync(pubspecPath, 'utf8');
    const isFlutter = /^\s*flutter\s*:/m.test(pubspec) || /sdk:\s*flutter\b/m.test(pubspec);
    return isFlutter ? { cmd: 'flutter', args: ['test'] } : { cmd: 'dart', args: ['test'] };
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
    `Could not auto-detect a test runner in ${repoRoot}. Specify runner or npm_script explicitly.`,
  );
}

function summarizeCommandOutput(raw: string, passed: boolean): string {
  const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (passed) {
    const tail = lines.slice(-12).join('\n');
    return tail.length <= 1200 ? tail : tail.slice(-1200);
  }

  const failureLines = lines.filter((l) =>
    /FAIL|ERROR|AssertionError|Expected|Received|✕|×|error TS\d+|\berror\s+•|Some tests failed|EXCEPTION CAUGHT BY|Compiler message:/i.test(
      l,
    ),
  );
  const selected = failureLines.length > 0 ? failureLines.slice(0, 20) : lines.slice(-20);
  const text = selected.join('\n');
  return text.length <= 1500 ? text : `${text.slice(0, 1497)}...`;
}
