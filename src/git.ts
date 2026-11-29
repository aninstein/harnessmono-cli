import { spawnSync } from 'node:child_process';

export class HarnessError extends Error {
  constructor(public code: string, message: string, public details: unknown = undefined) { super(message); }
}

export function git(cwd: string, args: string[], allowFailure = false): string {
  const result = spawnSync('git', ['-c', 'core.quotepath=false', ...args], {
    cwd, encoding: 'utf8', shell: false, windowsHide: true, timeout: 60_000,
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  if (result.error || result.status !== 0) {
    if (allowFailure) return '';
    throw new HarnessError('GIT_FAILED', 'Git operation failed', {
      operation: args[0], reason: result.error?.message ?? result.stderr.trim(),
    });
  }
  return result.stdout;
}

export function requireThat(condition: unknown, code: string, message: string, details?: unknown): asserts condition {
  if (!condition) throw new HarnessError(code, message, details);
}
