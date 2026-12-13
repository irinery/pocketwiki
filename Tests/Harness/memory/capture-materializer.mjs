import { materializeInitialCapture } from '../../../src/memory/store.mjs';

const MAX_BYTES = 2 * 1024 * 1024;

// JSON.parse checks the grammar. Inspect member names separately so a duplicate
// (including an escaped spelling) cannot silently replace an earlier value.
function checkMembers(text) {
  const objects = [];
  for (const item of text.matchAll(/[{}]|("(?:[^"\\]|\\[\s\S])*")(\s*:)?/g)) {
    if (item[0] === '{') {
      objects.push(new Set());
      if (objects.length > 4) throw new Error('invalid capture input');
    } else if (item[0] === '}') {
      objects.pop();
    } else if (item[2] !== undefined) {
      const keys = objects.at(-1);
      const key = JSON.parse(item[1]);
      if (!keys || keys.has(key)) throw new Error('invalid capture input');
      keys.add(key);
    }
  }
}

async function readInput() {
  let length = 0;
  const chunks = [];
  for await (const chunk of process.stdin) {
    length += chunk.length;
    if (length > MAX_BYTES) throw new Error('capture input too large');
    chunks.push(chunk);
  }
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks, length));
  const value = JSON.parse(text);
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).length !== 2 || !Object.hasOwn(value, 'journal') || !Object.hasOwn(value, 'timestamp')) {
    throw new Error('invalid capture input');
  }
  checkMembers(text);
  return value;
}

try {
  if (process.argv.length !== 2) throw new Error('invalid capture invocation');
  const { journal, timestamp } = await readInput();
  const records = await materializeInitialCapture(journal, timestamp);
  // Validate the aggregate output size before writing any part of the result.
  let bytes = 3; // braces and terminal LF
  const entries = [];
  for (const [id, record] of records) {
    const key = JSON.stringify(id);
    bytes += Buffer.byteLength(key) + 1 + Buffer.byteLength(record) + Number(entries.length > 0);
    if (bytes > MAX_BYTES) throw new Error('capture output too large');
    entries.push(`${key}:${record}`);
  }
  process.stdout.write(`{${entries.join(',')}}\n`);
} catch {
  process.exitCode = 1;
}
