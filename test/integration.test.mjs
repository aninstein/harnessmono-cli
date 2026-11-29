import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Harness } from '../dist/core.js';
import { channelRef, parseVersion, compareVersions, dateInZone } from '../dist/version.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
function git(cwd, ...args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 60_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  assert.equal(result.status, 0, result.stderr); return result.stdout.trim();
}
function run(cwd, args, expected = 0, env = {}) {
  const result = spawnSync(process.execPath, [cli, '--cwd', cwd, '--json', ...args], { encoding: 'utf8', windowsHide: true, timeout: 120_000, env: { ...process.env, ...env } });
  assert.equal(result.status, expected, result.stdout + result.stderr);
  return JSON.parse(result.stdout);
}
function fixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'eharness-test-'));
  t.after(() => {
    const target = path.resolve(dir);
    assert.equal(path.dirname(target), path.resolve(tmpdir()));
    assert.ok(path.basename(target).startsWith('eharness-test-'));
    rmSync(target, { recursive: true, force: true });
  });
  const remote = path.join(dir, 'remote.git'), a = path.join(dir, 'a'), b = path.join(dir, 'b');
  git(dir, 'init', '--bare', remote); git(dir, 'init', '-b', 'main', a);
  git(a, 'config', 'user.name', 'Harness Test'); git(a, 'config', 'user.email', 'harness@test.local');
  git(a, 'config', 'commit.gpgsign', 'false'); git(a, 'config', 'core.autocrlf', 'false');
  const files = {
    'AGENTS.md': '# Harness\n', 'readme.md': '# Readme\n', 'log.md': '# Log\n',
    'harness-mono.toml': 'schema_version = 1\n[repository]\nhttp_url = "https://host/team/harness.git"\nssh_url = "git@host:team/harness.git"\n',
    'content.md': 'initial\n', 'other.md': 'other\n',
  };
  files['Index.md'] = Object.keys({ ...files, 'Index.md': '' }).map(f => `- [${f}](${f})`).join('\n') + '\n';
  for (const [file, text] of Object.entries(files)) writeFileSync(path.join(a, file), text);
  git(a, 'add', '.'); git(a, 'commit', '-m', 'seed'); git(a, 'remote', 'add', 'origin', remote); git(a, 'push', '-u', 'origin', 'main');
  git(dir, '-c', 'core.autocrlf=false', 'clone', '-b', 'main', remote, b);
  git(b, 'config', 'user.name', 'Harness Test'); git(b, 'config', 'user.email', 'harness@test.local');
  git(b, 'config', 'commit.gpgsign', 'false'); git(b, 'config', 'core.autocrlf', 'false');
  return { dir, remote, a, b };
}
function edit(cwd, text = 'new capability\n') { writeFileSync(path.join(cwd, 'content.md'), text); }
function publish(cwd) { return run(cwd, ['publish', '-m', 'add capability', '--file', 'content.md']).data; }

test('numeric versions, dates and channel identities', () => {
  const versions = ['9', '10', '2'].map(n => parseVersion(`team/x/20261130-${n}`, n, 'team/x')).sort(compareVersions);
  assert.deepEqual(versions.map(v => v.sequence), [2, 9, 10]);
  assert.equal(parseVersion('team/x/20260230-1', 'a', 'team/x'), undefined);
  assert.equal(parseVersion('team/x/20261130-01', 'a', 'team/x'), undefined);
  assert.equal(dateInZone('Asia/Shanghai', new Date('2026-11-29T17:00:00Z')), '20261130');
  assert.notEqual(channelRef('team/a'), channelRef('team/b'));
});
test('start, selective publish, remote verification, idempotence and consumer sync', t => {
  const { a, b } = fixture(t);
  assert.equal(run(a, ['latest']).data, null);
  run(a, ['start', '--from', 'main']); edit(a);
  writeFileSync(path.join(a, 'other.md'), 'unrelated local work\n');
  const result = publish(a);
  assert.match(result.version, /^self-evolving\/\d{8}-1$/);
  assert.equal(git(a, 'show', `${result.sha}:other.md`), 'other');
  assert.equal(readFileSync(path.join(a, 'other.md'), 'utf8'), 'unrelated local work\n');
  assert.equal(run(a, ['publish', '-m', 'retry']).data.alreadyPublished, true);
  run(b, ['sync']); assert.equal(readFileSync(path.join(b, 'content.md'), 'utf8'), 'new capability\n');
  assert.equal(git(b, 'rev-parse', 'HEAD'), result.sha);
});
test('outdated publisher keeps changes and cannot hide the winner', t => {
  const { a, b } = fixture(t);
  run(a, ['start', '--from', 'main']); run(b, ['start', '--from', 'main']);
  edit(a, 'A\n'); edit(b, 'B\n'); const winner = publish(a);
  const failure = run(b, ['publish', '-m', 'B', '--all'], 1);
  assert.equal(failure.error.code, 'BASE_OUTDATED');
  assert.equal(readFileSync(path.join(b, 'content.md'), 'utf8'), 'B\n');
  assert.equal(run(b, ['latest']).data.sha, winner.sha);
});
test('server race after discovery is rejected atomically', t => {
  const { a, b } = fixture(t);
  const first = new Harness(a), second = new Harness(b);
  first.start('main'); second.start('main'); edit(a, 'A\n'); edit(b, 'B\n');
  const original = second.remoteSnapshot.bind(second);
  let injected = false;
  second.remoteSnapshot = () => {
    const snapshot = original();
    if (!injected) { injected = true; first.publish('A', ['content.md'], false); }
    return snapshot;
  };
  assert.throws(() => second.publish('B', ['content.md'], false), e => e.code === 'BASE_OUTDATED');
  assert.equal(original().versions.length, 1);
  assert.equal(second.session().pending.sha, git(b, 'rev-parse', 'HEAD'));
});
test('custom prefix persists and versions form a linear chain', t => {
  const { a, b } = fixture(t);
  run(a, ['config', 'set', 'prefix', 'team/research']);
  run(a, ['start', '--from', 'main']); edit(a, 'first\n'); const first = publish(a);
  run(a, ['start']); edit(a, 'second\n'); const second = publish(a);
  assert.match(second.version, /^team\/research\/\d{8}-2$/);
  assert.equal(git(a, 'rev-parse', `${second.sha}^`), first.sha);
  assert.equal(run(b, ['latest']).data, null);
  run(b, ['config', 'set', 'prefix', 'team/research']); run(b, ['use', first.version]);
  assert.equal(readFileSync(path.join(b, 'content.md'), 'utf8'), 'first\n');
});
test('dirty worktree, active session and unpublished branch commits prevent switching', t => {
  const { a, b } = fixture(t);
  run(a, ['start', '--from', 'main']); edit(a); publish(a);
  edit(b, 'keep\n'); assert.equal(run(b, ['sync'], 1).error.code, 'DIRTY_WORKTREE');
  git(b, 'add', '.'); git(b, 'commit', '-m', 'local only');
  assert.equal(run(b, ['sync'], 1).error.code, 'UNPUBLISHED_WORK');
  assert.equal(run(a, ['start']).ok, true);
  assert.equal(run(a, ['sync'], 1).error.code, 'UNPUBLISHED_WORK');
});
test('dry runs do not create branches, stage, commit or push', t => {
  const { a } = fixture(t);
  const branches = git(a, 'branch');
  run(a, ['start', '--from', 'main', '--dry-run']); assert.equal(git(a, 'branch'), branches);
  run(a, ['start', '--from', 'main']); edit(a); const before = git(a, 'rev-parse', 'HEAD');
  run(a, ['publish', '-m', 'preview', '--all', '--dry-run']);
  assert.equal(git(a, 'rev-parse', 'HEAD'), before); assert.equal(git(a, 'diff', '--cached'), '');
  assert.equal(run(a, ['latest']).data, null);
});
test('existing index and literal path escape are rejected without publishing', t => {
  const { a } = fixture(t); run(a, ['start', '--from', 'main']); edit(a); git(a, 'add', 'content.md');
  assert.equal(run(a, ['publish', '-m', 'x', '--file', 'other.md'], 1).error.code, 'STAGED_CHANGES');
  git(a, 'reset');
  assert.equal(run(a, ['publish', '-m', 'x', '--file', '../outside'], 1).error.code, 'INVALID_PATH');
});
test('checks validate selected snapshot, not unselected Wiki repairs', t => {
  const { a } = fixture(t); run(a, ['start', '--from', 'main']);
  writeFileSync(path.join(a, 'new.md'), 'new\n');
  writeFileSync(path.join(a, 'Index.md'), readFileSync(path.join(a, 'Index.md'), 'utf8') + '- [new.md](new.md)\n');
  run(a, ['check']);
  const result = run(a, ['publish', '-m', 'incomplete selection', '--file', 'new.md'], 1);
  assert.equal(result.error.code, 'CHECK_FAILED');
  assert.equal(run(a, ['latest']).data, null);
});
test('published commit is reconciled after lost local confirmation', t => {
  const { a } = fixture(t); run(a, ['start', '--from', 'main']); edit(a); const result = publish(a);
  const stateFile = new Harness(a).stateFile, state = JSON.parse(readFileSync(stateFile, 'utf8'));
  delete state.published; writeFileSync(stateFile, JSON.stringify(state));
  const recovered = run(a, ['publish', '-m', 'retry']).data;
  assert.equal(recovered.sha, result.sha); assert.equal(recovered.recovered, true);
  assert.equal(run(a, ['versions']).data.length, 1);
});
test('failed push preserves commit and retry publishes it once', t => {
  const { a, remote } = fixture(t); run(a, ['start', '--from', 'main']); edit(a);
  const hook = path.join(remote, 'hooks', 'pre-receive');
  writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const rejected = run(a, ['publish', '-m', 'x', '--all'], 1);
  assert.equal(rejected.error.code, 'PUBLISH_UNCONFIRMED');
  const pending = new Harness(a).session().pending;
  assert.equal(git(a, 'rev-parse', 'HEAD'), pending.sha);
  rmSync(hook); const result = run(a, ['publish', '-m', 'retry']).data;
  assert.equal(result.sha, pending.sha); assert.equal(run(a, ['versions']).data.length, 1);
});
test('unknown schema, broken links and missing Wiki are real check errors', t => {
  const { a } = fixture(t);
  writeFileSync(path.join(a, 'content.md'), '[bad](Missing.md)\n');
  const report = run(a, ['check'], 1).error.details;
  assert.ok(report.errors.some(e => e.code === 'BROKEN_LINK'));
  writeFileSync(path.join(a, 'harness-mono.toml'), 'schema_version = 99\n');
  assert.ok(run(a, ['check'], 1).error.details.errors.some(e => e.code === 'UNSUPPORTED_SCHEMA'));
});
test('invalid timezone and remote are reported, and malformed options fail', t => {
  const { a } = fixture(t);
  assert.equal(run(a, ['config', 'set', 'timezone', 'Not/AZone'], 1).error.code, 'INVALID_TIMEZONE');
  assert.equal(run(a, ['config', 'set', 'remote', '--oops'], 1).error.code, 'INVALID_ARGUMENT');
  assert.equal(run(a, ['start', '--all'], 1).error.code, 'INVALID_ARGUMENT');
});
test('existing edits can be explicitly adopted only on the exact remote baseline', t => {
  const { a, b } = fixture(t);
  edit(a, 'existing capability\n');
  assert.equal(run(a, ['start', '--from', 'main'], 1).error.code, 'DIRTY_WORKTREE');
  run(a, ['start', '--from', 'main', '--adopt']); const result = publish(a);
  edit(b, 'preserve stale edits\n');
  assert.equal(run(b, ['start', '--adopt'], 1).error.code, 'BASE_OUTDATED');
  assert.equal(readFileSync(path.join(b, 'content.md'), 'utf8'), 'preserve stale edits\n');
  assert.equal(run(a, ['latest']).data.sha, result.sha);
});
test('unpublished detached commits cannot be switched away', t => {
  const { a, b } = fixture(t); run(a, ['start', '--from', 'main']); edit(a); publish(a);
  git(b, 'switch', '--detach'); edit(b, 'detached local\n'); git(b, 'add', '.'); git(b, 'commit', '-m', 'local');
  const head = git(b, 'rev-parse', 'HEAD');
  assert.equal(run(b, ['sync'], 1).error.code, 'UNPUBLISHED_WORK');
  assert.equal(git(b, 'rev-parse', 'HEAD'), head);
});
test('remote without atomic push is rejected without partial refs', t => {
  const { a, remote } = fixture(t); run(a, ['start', '--from', 'main']); edit(a);
  git(remote, 'config', 'receive.advertiseAtomic', 'false');
  assert.equal(run(a, ['publish', '-m', 'atomic required', '--all'], 1).error.code, 'PUBLISH_UNCONFIRMED');
  assert.equal(run(a, ['versions']).data.length, 0);
  assert.ok(new Harness(a).session().pending.sha);
});
test('sync restores pinned code submodule and protects nested local edits', t => {
  const { a, b, dir } = fixture(t);
  const code = path.join(dir, 'code'), codeRemote = path.join(dir, 'code.git');
  git(dir, 'init', '--bare', codeRemote); git(codeRemote, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  git(dir, 'init', '-b', 'main', code);
  git(code, 'config', 'user.name', 'Harness Test'); git(code, 'config', 'user.email', 'harness@test.local');
  git(code, 'config', 'commit.gpgsign', 'false'); git(code, 'config', 'core.autocrlf', 'false');
  writeFileSync(path.join(code, 'code.txt'), 'pinned code\n'); git(code, 'add', '.'); git(code, 'commit', '-m', 'code seed');
  git(code, 'remote', 'add', 'origin', codeRemote); git(code, 'push', '-u', 'origin', 'main');
  run(a, ['start', '--from', 'main']);
  for (const relative of ['resources', 'resources/repositories']) {
    const folder = path.join(a, relative); mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, 'readme.md'), '# Resources\n'); writeFileSync(path.join(folder, 'log.md'), '# Log\n');
    const child = relative === 'resources' ? '[repositories/](repositories/Index.md)' : '[code/](code/)';
    writeFileSync(path.join(folder, 'Index.md'), '[Index.md](Index.md)\n[readme.md](readme.md)\n[log.md](log.md)\n' + child + '\n');
  }
  git(a, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-b', 'main', codeRemote, 'resources/repositories/code');
  writeFileSync(path.join(a, 'Index.md'), readFileSync(path.join(a, 'Index.md'), 'utf8') + '[resources/](resources/Index.md)\n[.gitmodules](.gitmodules)\n');
  run(a, ['publish', '-m', 'add code resource', '--all']);
  writeFileSync(path.join(code, 'code.txt'), 'new remote code\n'); git(code, 'add', '.'); git(code, 'commit', '-m', 'new code'); git(code, 'push');
  const env = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'protocol.file.allow', GIT_CONFIG_VALUE_0: 'always' };
  run(b, ['sync'], 0, env);
  const mounted = path.join(b, 'resources/repositories/code/code.txt');
  assert.equal(readFileSync(mounted, 'utf8').trim(), 'pinned code');
  writeFileSync(mounted, 'local nested work\n');
  assert.equal(run(b, ['sync'], 1, env).error.code, 'DIRTY_WORKTREE');
  assert.equal(readFileSync(mounted, 'utf8'), 'local nested work\n');
});
