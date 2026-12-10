/** Ensure the standalone relay never silently regains desktop/traversal code. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const result = spawnSync('cargo', [
  'metadata', '--manifest-path', 'relay/Cargo.toml', '--locked', '--format-version', '1',
], { cwd: root, encoding: 'utf8' });
if (result.error || result.status !== 0) {
  throw new Error(result.error?.message || result.stderr || 'cargo metadata failed');
}
const metadata = JSON.parse(result.stdout);
const relay = metadata.packages.find((item) => item.name === 'hrafnspan-relay');
assert.ok(relay);
assert.equal(relay.license, 'AGPL-3.0-or-later', 'Do not relicense extracted source implicitly');
for (const item of metadata.packages) {
  if (item.id === relay.id) continue;
  assert.ok(item.source?.startsWith('registry+'), `Non-registry dependency: ${item.name}`);
  assert.ok(!/hrafnspan|openremote|easytier/i.test(item.name), `Traversal/desktop dependency: ${item.name}`);
  assert.ok(item.license && !/\b(?:A?GPL|LGPL)/.test(item.license), `Review copyleft dependency: ${item.name}`);
}
for (const name of ['protocol.rs', 'server.rs', 'bandwidth.rs', 'stun_server.rs', 'main.rs']) {
  const source = readFileSync(new URL(`../relay/src/${name}`, import.meta.url), 'utf8');
  assert.ok(!/\b(?:hrafnspan_punch|hrafnspan_common|PortSweep|PortTable|SocketSet)\b/.test(source),
    `Unexpected client traversal/helper reference in ${name}`);
}
console.log(`Relay boundary passed: ${metadata.packages.length} packages, no desktop or traversal dependency.`);
