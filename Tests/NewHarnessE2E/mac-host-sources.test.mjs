import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { basename } from 'node:path';

test('o target macOS de teste compila os mesmos fontes Swift que o app', async () => {
  const cwd = fileURLToPath(new URL('../../', import.meta.url));
  const paths = execFileSync('git', ['ls-files', '-z', 'Sources/PocketWikiMac'], { cwd, encoding: 'utf8' });
  const expected = paths.split('\0').filter(file => file.endsWith('.swift') &&
    !file.startsWith('Sources/PocketWikiMac/Resources/')).map(file => basename(file));
  const project = await readFile(new URL('./MacOSHost/PocketWikiMacNHTestHost.xcodeproj/project.pbxproj', import.meta.url), 'utf8');
  const phases = [...project.matchAll(/isa = PBXSourcesBuildPhase;[^}]+/g)];
  const app = phases.find(([block]) => block.includes('WikiAppStore.swift in Sources'));
  assert.ok(app, 'fase de compilação do app ausente');
  const compiled = [...app[0].matchAll(/\/\* ([^*\n]+\.swift) in Sources \*\//g)].map(match => match[1]);
  assert.deepEqual(compiled.sort(), expected.sort(), 'regenere o projeto conforme MacOSHost/README.md');
});
