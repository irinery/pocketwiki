import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { constants } from 'node:fs';
import { mkdtemp, mkdir, open, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// No fixture is deleted or replaced; the helper appends only to its own new file.
test('leitor valida objeto capturado e mantém seleção limitada ordenada', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'memory-reader-identity-'));
  const source = fileURLToPath(new URL('../../../src/harness/memory/trusted-session-reader.c', import.meta.url));
  const reader = path.join(root, 'reader');
  const build = spawnSync('cc', ['-std=c11', '-Wall', '-Wextra', '-Werror', source, '-o', reader], { encoding:'utf8' });
  assert.equal(build.status, 0, build.stderr);
  const directory = path.join(root, 'data');
  await mkdir(directory, { mode:0o700 });
  await writeFile(path.join(directory, 'read.txt'), 'dados originais', { flag:'wx', mode:0o600 });
  await writeFile(path.join(directory, 'changed.txt'), 'conteudo', { flag:'wx', mode:0o600 });
  await writeFile(path.join(directory, 'linked.txt'), 'arquivo', { flag:'wx', mode:0o600 });
  await symlink('read.txt', path.join(directory, 'symlink.txt'));
  await symlink('data', path.join(root, 'alias'));
  await mkdir(path.join(directory, 'captures'), { mode:0o700 });
  const sessionID = '40000000-0000-4000-8000-000000000001';
  const session = JSON.stringify({ id:sessionID, messages:[] });
  await writeFile(path.join(directory, 'captures', `session-${sessionID}.json`), session, { flag:'wx', mode:0o600 });
  const rootHandle = await open(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  const dir = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const ok = spawnSync(reader, ['read', 'read.txt'], { stdio:['ignore','pipe','ignore',dir.fd] });
    assert.equal(ok.status, 0);
    assert.equal(ok.stdout.toString(), 'dados originais');
    const symlinkResult = spawnSync(reader, ['read', 'symlink.txt'], { stdio:['ignore','pipe','ignore',dir.fd] });
    assert.equal(symlinkResult.status, 11);
    assert.equal(symlinkResult.stdout.length, 0);
    const ancestor = spawnSync(reader, ['read', 'alias/read.txt'], { stdio:['ignore','pipe','ignore',rootHandle.fd] });
    assert.equal(ancestor.status, 11);
    assert.equal(ancestor.stdout.length, 0);
    const scan = spawnSync(reader, ['scan', 'data'], { stdio:['ignore','pipe','ignore',rootHandle.fd] });
    assert.equal(scan.status, 0);
    assert.equal(scan.stdout.subarray(0, 36).toString(), sessionID);
    assert.equal(scan.stdout.readUInt32BE(36), Buffer.byteLength(session));
    assert.equal(scan.stdout.subarray(40).toString(), session);
    const harnessSource = path.join(root, 'check.c');
    const harness = path.join(root, 'check');
    // Compile the actual static functions into a tiny test driver, with no hooks
    // or timing races in the production binary.
    await writeFile(harnessSource, `#define main reader_main
#include ${JSON.stringify(source)}
#undef main
#include <stdio.h>
int main(int argc, char **argv) {
  if (argc != 3) return 1;
  int dir=open(argv[1], O_RDONLY | O_DIRECTORY); if(dir<0) return 2;
  if (!strcmp(argv[2], "heap")) {
    struct candidate heap[SESSION_LIMIT], all[1200]; size_t count=0;
    for (int i=0;i<1200;i++) {
      struct candidate x={0}; x.mtime.tv_sec=(i*37)%107; x.mtime.tv_nsec=(i*17)%11; snprintf(x.name,sizeof x.name,"session-%036d.json",i); all[i]=x;
      if (count<SESSION_LIMIT) { heap[count]=x; heap_up(heap,count++); }
      else if (compare_candidates(&x,&heap[0])<0) {heap[0]=x;heap_down(heap,count,0);}
    }
    qsort(heap,count,sizeof heap[0],compare_sort); qsort(all,1200,sizeof all[0],compare_sort);
    for (size_t i=0;i<count;i++) if(compare_candidates(&heap[i],&all[i])) return 3;
    close(dir); return 0;
  }
  int fd=openat(dir,argv[2],O_RDONLY | O_NOFOLLOW); struct stat selected;
  if(fd<0 || fstat(fd,&selected)) return 4;
  if (!strcmp(argv[2],"changed.txt")) {int w=openat(dir,argv[2],O_WRONLY | O_APPEND); if(w<0 || write(w,"x",1)!=1 || close(w)) return 5;}
  else if (!strcmp(argv[2],"linked.txt")) {if(linkat(dir,argv[2],dir,"new-hardlink.txt",0)) return 6;}
  int result=read_file(fd,dir,argv[2],&selected,NULL); close(fd);close(dir); return result;
}
`, { flag:'wx', mode:0o600 });
    const compiled = spawnSync('cc', ['-std=c11', '-Wall', '-Wextra', '-Werror', harnessSource, '-o', harness], { encoding:'utf8' });
    assert.equal(compiled.status, 0, compiled.stderr);
    for (const filename of ['changed.txt', 'linked.txt']) {
      const result = spawnSync(harness, [directory, filename]);
      assert.equal(result.status, 11, filename);
      assert.equal(result.stdout.length, 0, filename);
    }
    assert.equal(spawnSync(harness, [directory, 'heap']).status, 0);
  } finally { await dir.close(); await rootHandle.close(); }
});
