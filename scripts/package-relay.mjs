/** Package a separately built relay; never publishes or modifies a Git ref. */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = fileURLToPath(new URL('../', import.meta.url));
const { values } = parseArgs({ options: {
  binary: { type: 'string' }, target: { type: 'string' }, output: { type: 'string' },
  'include-source': { type: 'boolean', default: false },
} });
const targets = {
  'x86_64-unknown-linux-musl': 'linux-x64',
  'aarch64-unknown-linux-musl': 'linux-arm64',
  'x86_64-pc-windows-msvc': 'windows-x64',
};
if (!values.binary || !targets[values.target]) {
  throw new Error('Usage: node scripts/package-relay.mjs --binary <file> --target <Rust triple> [--output <dir>]');
}
const binary = resolve(values.binary);
const version = readFileSync(join(root, 'relay/Cargo.toml'), 'utf8').match(/^version\s*=\s*"([0-9.]+)"/m)?.[1];
if (!version || !statSync(binary).isFile()) throw new Error('Missing version or binary');
function run(command, args, cwd = root) {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8' });
  if (result.error || result.status !== 0) throw new Error(result.error?.message || result.stderr || `${command} failed`);
  return result.stdout;
}
const output = resolve(values.output || join(root, 'dist/relay'));
mkdirSync(output, { recursive: true });
const stage = mkdtempSync(join(output, '.relay-stage-'));
const name = `hrafnspan-relay-${version}-${targets[values.target]}`;
const packageDir = join(stage, name);
mkdirSync(packageDir);
const exe = values.target.includes('windows') ? 'hrafnspan-relay.exe' : 'hrafnspan-relay';
copyFileSync(binary, join(packageDir, exe));
for (const file of ['LICENSE', 'NOTICE', 'README.md', 'SOURCE.json', 'DEPENDENCIES.json']) {
  copyFileSync(join(root, 'relay', file), join(packageDir, file));
}
cpSync(join(root, 'relay/deploy'), join(packageDir, 'deploy'), { recursive: true });
const metadata = JSON.parse(run('cargo', ['metadata', '--manifest-path', 'relay/Cargo.toml', '--locked', '--format-version', '1']));
const notices = join(packageDir, 'third-party-licenses');
mkdirSync(notices);
for (const pkg of metadata.packages) {
  if (!pkg.source) continue;
  const packageRoot = dirname(pkg.manifest_path);
  const files = readdirSync(packageRoot).filter((file) =>
    /^(?:licen[cs]e|copying|copyright|notice)(?:$|[-_.])/i.test(file) && statSync(join(packageRoot, file)).isFile());
  const destination = join(notices, `${pkg.name}-${pkg.version}`);
  const supplied = join(root, 'relay/third-party-licenses', `${pkg.name}-${pkg.version}`);
  if (!files.length && existsSync(supplied)) {
    cpSync(supplied, destination, { recursive: true });
    continue;
  }
  if (!files.length) throw new Error(`No license text found for ${pkg.name}; review before packaging`);
  mkdirSync(destination);
  for (const file of files) copyFileSync(join(packageRoot, file), join(destination, file));
}
const hash = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');
writeFileSync(join(packageDir, 'BUILD-INFO.json'), JSON.stringify({
  version, target: values.target, binary_sha256: hash(binary),
  commit: run('git', ['rev-parse', 'HEAD']).trim(),
  dirty: Boolean(run('git', ['status', '--porcelain']).trim()),
}, null, 2) + '\n');
const extension = values.target.includes('windows') ? '.zip' : '.tar.gz';
const archive = join(output, name + extension);
if (existsSync(archive)) throw new Error(`Output already exists: ${archive}`);
run('tar', [...(extension === '.zip' ? ['-a', '-cf'] : ['-czf']), archive, '-C', stage, basename(packageDir)]);
writeFileSync(archive + '.sha256', `${hash(archive)}  ${basename(archive)}\n`);
console.log(archive);

// A single shared source archive serves all platform deployment packages.
if (values['include-source']) {
  const sourceName = `hrafnspan-relay-${version}-source`;
  const source = join(stage, sourceName);
  mkdirSync(source);
  for (const file of ['Cargo.toml', 'Cargo.lock', 'LICENSE', 'NOTICE', 'README.md']) {
    copyFileSync(join(root, 'relay', file), join(source, file));
  }
  for (const dir of ['src', 'tests', 'deploy', 'third-party-licenses']) {
    cpSync(join(root, 'relay', dir), join(source, dir), { recursive: true });
  }
  const sourceArchive = join(output, sourceName + '.zip');
  if (existsSync(sourceArchive)) throw new Error(`Output already exists: ${sourceArchive}`);
  run('tar', ['-a', '-cf', sourceArchive, '-C', stage, sourceName]);
  writeFileSync(sourceArchive + '.sha256', `${hash(sourceArchive)}  ${basename(sourceArchive)}\n`);
  console.log(sourceArchive);
}
