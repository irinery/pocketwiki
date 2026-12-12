import { spawn, spawnSync } from 'node:child_process';

// Cleanup requires a working process table. Fail before starting any workload.
export function requireProcessListing(env = process.env) {
  const snapshot = spawnSync('ps', ['-axo', 'pid=,ppid='], { env, encoding: 'utf8', timeout: 5000 });
  const records = (snapshot.stdout || '').split('\n')
    .map((line) => /^\s*(\d+)\s+(\d+)\s*$/.exec(line))
    .filter(Boolean);
  if (snapshot.status !== 0 || !records.some((record) => Number(record[1]) === process.pid && Number(record[2]) === process.ppid)) {
    const error = new Error('ps indisponível ou incapaz de listar a árvore de processos');
    error.exitCode = 2;
    throw error;
  }
}

// Run each command in its own process group so timeout kills the complete tree.
export function runWithinDeadline(binary, args, options, deadline, cap = 180_000) {
  try {
    // killProcessTree invokes ps using this process's environment.
    requireProcessListing(process.env);
    requireProcessListing(options.env || process.env);
  } catch (error) {
    return Promise.resolve({ status: null, error });
  }
  const timeLeft = Math.min(cap, deadline - Date.now());
  if (timeLeft <= 0) return Promise.resolve({ status: null, error: Object.assign(new Error('global scenario deadline exceeded'), { code: 'ETIMEDOUT' }) });
  return new Promise((resolve) => {
    const { snapshotProcesses, oneIPCMessage = false, ...spawnOptions } = options;
    const stdio = ['ignore', 'pipe', 'pipe'];
    if (oneIPCMessage) stdio.push('ipc');
    const child = spawn(binary, args, { ...spawnOptions, detached: true, stdio });
    let stdout = '';
    let stderr = '';
    let error;
    let exceeded = false;
    let received = 0;
    const limit = options.maxBuffer || 10 * 1024 * 1024;
    function kill() {
      if (!child.pid) return;
      try { killProcessTree(child.pid, snapshotProcesses); } catch (cleanupError) {
        error = new Error('deadline exceeded; cleanup failed: ' + cleanupError.message);
        error.code = 'ETIMEDOUT';
        // A detached survivor may retain the pipes forever; never wait for it.
        child.stdout.destroy();
        child.stderr.destroy();
      }
    }
    let observation;
    if (oneIPCMessage) child.on('message', message => {
      if (error) return;
      if (observation !== undefined || Buffer.byteLength(JSON.stringify(message)) > 16_384) {
        error = new Error('invalid scenario IPC');
        kill();
        return;
      }
      observation = message;
    });
    const timer = setTimeout(() => {
      exceeded = true;
      error = Object.assign(new Error('global scenario deadline exceeded'), { code: 'ETIMEDOUT' });
      kill();
    }, timeLeft);
    for (const [stream, name] of [[child.stdout, 'stdout'], [child.stderr, 'stderr']]) {
      stream.setEncoding('utf8').on('data', (chunk) => {
        if (error) return;
        received += Buffer.byteLength(chunk);
        if (received > limit) {
          error = new Error('process output exceeds maxBuffer');
          kill();
          return;
        }
        if (name === 'stdout') stdout += chunk; else stderr += chunk;
      });
    }
    child.once('error', (err) => { error ??= err; });
    child.once('close', (status) => {
      clearTimeout(timer);
      if (oneIPCMessage && observation === undefined && !error) error = new Error('missing scenario IPC');
      resolve({ status: exceeded || error ? null : status, stdout, stderr, error, ...(oneIPCMessage ? { observation } : {}) });
    });
  });
}

// Stop each group before enumerating its descendants, then rescan until stable.
export function killProcessTree(rootPID, snapshotProcesses = () => spawnSync('ps', ['-axo', 'pid=,ppid='], { encoding: 'utf8', timeout: 5000 })) {
  const frozen = new Set();
  const stop = (pid) => {
    try { process.kill(-pid, 'SIGSTOP'); } catch {}
    try { process.kill(pid, 'SIGSTOP'); } catch {}
    frozen.add(pid);
  };
  stop(rootPID);
  let snapshotFailure;
  for (;;) {
    const snapshot = snapshotProcesses();
    if (snapshot.status !== 0 || !snapshot.stdout?.trim()) {
      snapshotFailure = new Error('process listing failed during cleanup');
      break;
    }
    const children = new Map();
    for (const line of (snapshot.stdout || '').split('\n')) {
      const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
      if (!match) continue;
      const pid = Number(match[1]); const parent = Number(match[2]);
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent).push(pid);
    }
    let added = false;
    const pending = [rootPID];
    while (pending.length) {
      for (const pid of children.get(pending.pop()) || []) {
        pending.push(pid);
        if (!frozen.has(pid)) { stop(pid); added = true; }
      }
    }
    if (!added) break;
  }
  for (const pid of [...frozen].reverse()) {
    try { process.kill(-pid, 'SIGKILL'); } catch {}
    try { process.kill(pid, 'SIGKILL'); } catch {}
  }
  if (snapshotFailure) throw snapshotFailure;
}
