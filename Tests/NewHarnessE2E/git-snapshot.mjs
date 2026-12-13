import { spawnSync } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';

function gitTimeout(deadline) {
  const remaining = Math.min(30_000, deadline - Date.now());
  if (!(remaining > 0)) throw Object.assign(new Error('git snapshot deadline exceeded'), { code: 'ETIMEDOUT' });
  return remaining;
}

export function assertTrackedFlags(repository, deadline = Infinity) {
  const flags = spawnSync('git', ['-C', repository, 'ls-files', '-v', '-z'], { timeout: gitTimeout(deadline), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (flags.status !== 0) throw new Error('cannot inspect tracked file flags: ' + repository);
  if (flags.stdout.split('\0').some(record => record && (record[0] === 'S' || /^[a-z]$/.test(record[0])))) throw new Error('skip-worktree or assume-unchanged tracked file: ' + repository);
}

// Untracked generated projects are expected, but tracked changes and hidden flags are not.
export function assertTrackedCheckoutClean(repository) {
  assertTrackedFlags(repository);
  const status = spawnSync('git', ['-C', repository, 'status', '--porcelain=v1', '--untracked-files=no'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (status.status !== 0 || status.stdout.trim()) throw new Error('checkout has tracked modifications or cannot be inspected: ' + repository);
}

// Build only files in the immutable tree, never ignored or untracked worktree files.
export async function exportGitSnapshot(repository, sha, destination, deadline = Infinity) {
  if (!/^[a-f0-9]{40}$/.test(sha)) throw new Error('invalid pinned SHA');
  assertTrackedFlags(repository, deadline);
  const head = spawnSync('git', ['-C', repository, 'rev-parse', 'HEAD'], { encoding: 'utf8', timeout: gitTimeout(deadline) });
  const status = spawnSync('git', ['-C', repository, 'status', '--porcelain=v1', '--untracked-files=no'], { encoding: 'utf8', timeout: gitTimeout(deadline) });
  if (head.status !== 0 || head.stdout.trim() !== sha || status.status !== 0 || status.stdout.trim()) throw new Error('pinned checkout differs or has tracked modifications: ' + repository);
  await mkdir(path.dirname(destination), { recursive: true });
  const clone = spawnSync('git', ['clone', '--shared', '--no-checkout', repository, destination], { encoding: 'utf8', timeout: gitTimeout(deadline) });
  if (clone.status !== 0) throw new Error('cannot clone pinned snapshot: ' + (clone.stderr || clone.error?.message || 'git clone failed'));
  const checkout = spawnSync('git', ['-C', destination, 'checkout', '--detach', sha], { encoding: 'utf8', timeout: gitTimeout(deadline) });
  if (checkout.status !== 0) throw new Error('cannot checkout pinned snapshot: ' + (checkout.stderr || checkout.error?.message || 'git checkout failed'));
  return destination;
}
