// Accept only completed, named Go tests in the intended packages. Preserve
// verbose output in memory for the service-specific parsers, never in reports.
export function verifyGoTests(result, expected) {
  if (result?.status !== 0 || result.error || typeof result.stdout !== 'string') throw new Error('go test failed');
  const passed = new Set();
  const packages = new Set();
  const output = [];
  for (const line of result.stdout.trimEnd().split('\n')) {
    let event;
    try { event = JSON.parse(line); } catch { throw new Error('invalid go test stream'); }
    const pkg = event?.Package?.replace(/^github\.com\/irinery\/pocketkernel\//, '');
    if (!Object.hasOwn(expected, pkg) || event.Package !== 'github.com/irinery/pocketkernel/' + pkg ||
        ['skip', 'fail', 'build-fail'].includes(event.Action) || packages.has(pkg)) throw new Error('unexpected test result');
    if (event.Action === 'output' && event.Test && expected[pkg].includes(event.Test)) output.push(event.Output);
    if (event.Action !== 'pass') continue;
    if (!event.Test) packages.add(pkg);
    else {
      const key = pkg + ':' + event.Test;
      if (passed.has(key)) throw new Error('repeated test result');
      passed.add(key);
    }
  }
  for (const [pkg, tests] of Object.entries(expected)) {
    if (!packages.has(pkg) || !tests.length || tests.some(test => !passed.has(pkg + ':' + test))) {
      throw new Error('incomplete test result');
    }
  }
  return { status: 0, stdout: output.join('') };
}

export function verifyProviderClients(stdout, identity) {
  const lines = stdout.split('\n').filter(line => line.includes('provider rig language='));
  const clients = ['js', 'swift'];
  const tail = ' wiki_sha=' + identity.pocketwiki_sha + ' wiki_dirty=false kernel_sha=' + identity.pocketkernel_sha +
    ' kernel_dirty=false schema_sha256=' + identity.schema_sha256;
  if (lines.length !== clients.length || !clients.every(client =>
    lines.some(line => line.endsWith('provider rig language=' + client + tail)))) throw new Error('provider identity mismatch');
  return clients;
}
