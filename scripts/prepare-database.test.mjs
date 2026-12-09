import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareDatabase } from './prepare-database.mjs';

const id = '12345678-1234-1234-1234-123456789abc';
function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'hrafnspan-d1-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const config = '[[d1_databases]]\nbinding = "OTHER"\ndatabase_name = "other"\ndatabase_id = "other-id"\n\n'
    + '[[d1_databases]]\nbinding = "DB"\ndatabase_name = "hrafnspan"\ndatabase_id = "00000000-0000-0000-0000-000000000000"\nmigrations_dir = "migrations"\n\n[build]\ncommand = "unchanged"\n';
  writeFileSync(join(directory, 'wrangler.toml'), config);
  return { directory, config, log() {} };
}

test('first build creates D1, binds only DB, then migrates; next build reuses it', (t) => {
  const options = fixture(t);
  const calls = [];
  let exists = false;
  options.command = (args) => {
    calls.push(args);
    if (args[1] === 'list') return JSON.stringify(exists ? [{ name: 'hrafnspan', uuid: id }] : []);
    if (args[1] === 'create') { exists = true; return ''; }
    assert.ok(readFileSync(join(options.directory, 'wrangler.toml'), 'utf8').includes(`database_id = "${id}"`));
    return 'migrated';
  };
  assert.equal(prepareDatabase(options), id);
  assert.deepEqual(calls, [
    ['d1', 'list', '--json'], ['d1', 'create', 'hrafnspan'], ['d1', 'list', '--json'],
    ['d1', 'migrations', 'apply', 'DB', '--remote', '--force'],
  ]);
  const config = readFileSync(join(options.directory, 'wrangler.toml'), 'utf8');
  assert.ok(config.includes('database_id = "other-id"'));
  assert.ok(config.includes('[build]\ncommand = "unchanged"'));
  calls.length = 0;
  prepareDatabase(options);
  assert.equal(calls.length, 2);
  assert.equal(calls[0][1], 'list');
  assert.equal(calls[1][1], 'migrations');
});

test('list permission failure stops without creating or modifying configuration', (t) => {
  const options = fixture(t);
  let calls = 0;
  options.command = () => { calls++; throw new Error('D1 access denied'); };
  assert.throws(() => prepareDatabase(options), /access denied/);
  assert.equal(calls, 1);
  assert.equal(readFileSync(join(options.directory, 'wrangler.toml'), 'utf8'), options.config);
});

test('concurrent creation reuses the database another build created', (t) => {
  const options = fixture(t);
  let exists = false;
  options.command = (args) => {
    if (args[1] === 'list') return JSON.stringify(exists ? [{ name: 'hrafnspan', uuid: id }] : []);
    if (args[1] === 'create') { exists = true; throw new Error('already exists'); }
    return '';
  };
  assert.equal(prepareDatabase(options), id);
});

test('migration failure prevents successful initialization', (t) => {
  const options = fixture(t);
  options.command = (args) => {
    if (args[1] === 'list') return JSON.stringify([{ name: 'hrafnspan', uuid: id }]);
    throw new Error('migration failed');
  };
  assert.throws(() => prepareDatabase(options), /migration failed/);
});
