import { closeSync, existsSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { git, HarnessError, requireThat } from './git.js';
import { channelRef, compareVersions, dateInZone, nextVersion, parseVersion, type Version } from './version.js';
import { check } from './check.js';

export interface Settings { prefix: string; remote: string; timezone: string }
interface Session {
  schema: 1; settings: Settings; base: string; baseVersion: string | null;
  channel: string; branch: string; startedAt: string;
  pending?: { version: string; sha: string; expectedChannel: string };
  published?: { version: string; sha: string };
}
export class Harness {
  root: string;
  stateFile: string;
  constructor(cwd: string) {
    this.root = git(cwd, ['rev-parse', '--show-toplevel']).trim();
    this.stateFile = path.resolve(this.root, git(this.root, ['rev-parse', '--git-path', 'eharness-state.json']).trim());
  }
  settings(): Settings {
    return {
      prefix: git(this.root, ['config', '--get', 'eharness.prefix'], true).trim() || 'self-evolving',
      remote: git(this.root, ['config', '--get', 'eharness.remote'], true).trim() || 'origin',
      timezone: git(this.root, ['config', '--get', 'eharness.timezone'], true).trim() || 'Asia/Shanghai',
    };
  }
  configure(key: string, value: string, dryRun = false) {
    requireThat(['prefix', 'remote', 'timezone'].includes(key), 'INVALID_CONFIG', 'Supported keys: prefix, remote, timezone');
    const session = this.session();
    requireThat(!session || !!session.published, 'ACTIVE_SESSION', 'Finish this evolution before changing settings');
    if (key === 'prefix') {
      requireThat(!value.startsWith('eharness-') && !value.startsWith('codex/') && value.length > 0, 'INVALID_PREFIX', 'Prefix uses a reserved namespace or is empty');
      git(this.root, ['check-ref-format', '--branch', `${value}/20000101-1`]);
    }
    if (key === 'remote') {
      requireThat(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(value), 'INVALID_REMOTE', 'Use a configured remote name');
      git(this.root, ['remote', 'get-url', value]);
    }
    if (key === 'timezone') { try { dateInZone(value); } catch { throw new HarnessError('INVALID_TIMEZONE', 'Unknown IANA timezone'); } }
    if (!dryRun) git(this.root, ['config', '--local', `eharness.${key}`, value]);
    return { ...this.settings(), [key]: value, dryRun };
  }
  session(): Session | null {
    if (!existsSync(this.stateFile)) return null;
    try {
      const value = JSON.parse(readFileSync(this.stateFile, 'utf8'));
      requireThat(value.schema === 1 && value.settings && value.branch && value.base, 'INVALID_STATE', 'Unsupported evolution state');
      return value;
    } catch (error) { if (error instanceof HarnessError) throw error; throw new HarnessError('INVALID_STATE', 'Cannot read evolution state; preserve it and inspect before recovery'); }
  }
  save(session: Session) {
    const temporary = this.stateFile + '.writing';
    writeFileSync(temporary, JSON.stringify(session, null, 2) + '\n'); renameSync(temporary, this.stateFile);
  }
  locked<T>(operation: () => T): T {
    const file = this.stateFile + '.lock';
    let fd: number;
    try { fd = openSync(file, 'wx'); } catch { throw new HarnessError('WORKSPACE_LOCKED', 'Another operation or an interrupted operation owns this worktree lock', { file }); }
    try { writeFileSync(fd, `${process.pid}\n`); return operation(); }
    finally { closeSync(fd); unlinkSync(file); }
  }
  remoteSnapshot() {
    const settings = this.settings();
    const refs = new Map(git(this.root, ['ls-remote', '--heads', settings.remote]).trim().split('\n').filter(Boolean)
      .map(line => { const [sha, ref] = line.split(/\s+/); return [ref, sha] as [string, string]; }));
    const versions = [...refs].map(([ref, sha]) => parseVersion(ref.replace(/^refs\/heads\//, ''), sha, settings.prefix))
      .filter((v): v is Version => !!v).sort(compareVersions);
    const latest = versions.at(-1) ?? null;
    const headRef = channelRef(settings.prefix), channel = refs.get(headRef) ?? '';
    requireThat(!channel || latest?.sha === channel, 'CHANNEL_DIVERGED', 'Published branches disagree with the channel pointer; inspect remote history');
    return { settings, refs, versions, latest, channel, headRef };
  }
  changes() { return git(this.root, ['status', '--porcelain=v1', '--untracked-files=all', '--ignore-submodules=none']); }
  clean() { requireThat(!this.changes(), 'DIRTY_WORKTREE', 'Commit or preserve local work before changing snapshots'); }
  ensureNoUnpublishedWork() {
    const s = this.session();
    requireThat(!s || (!!s.published && git(this.root, ['rev-parse', 'HEAD']).trim() === s.published.sha), 'UNPUBLISHED_WORK', 'An evolution is active or contains unpublished commits; keep this worktree');
    const branch = git(this.root, ['symbolic-ref', '--quiet', '--short', 'HEAD'], true).trim();
    if (!(s?.published && branch === s.branch)) {
      const head = git(this.root, ['rev-parse', 'HEAD']).trim();
      const remote = this.settings().remote;
      const refs = git(this.root, ['ls-remote', '--heads', remote]).split('\n').map(l => l.split(/\s+/)[0]);
      requireThat(refs.includes(head), 'UNPUBLISHED_WORK', 'Current branch tip is not published on the configured remote');
    }
  }
  fetchBranch(branch: string, sha: string) {
    git(this.root, ['fetch', '--no-tags', this.settings().remote, `refs/heads/${branch}`]);
    requireThat(git(this.root, ['rev-parse', 'FETCH_HEAD']).trim() === sha, 'BASE_OUTDATED', 'Remote changed while fetching; retry discovery');
  }
  status() {
    const snapshot = this.remoteSnapshot();
    return { root: this.root, ...snapshot.settings, head: git(this.root, ['rev-parse', 'HEAD']).trim(),
      branch: git(this.root, ['symbolic-ref', '--quiet', '--short', 'HEAD'], true).trim() || null,
      latest: snapshot.latest, channelRef: snapshot.headRef, changes: this.changes(), session: this.session() };
  }
  start(from?: string, dryRun = false, adopt = false) {
    if (!adopt) this.clean();
    else requireThat(!git(this.root, ['diff', '--cached', '--name-only']), 'STAGED_CHANGES', 'Review and unstage existing index changes before adopting work');
    this.ensureNoUnpublishedWork();
    const snapshot = this.remoteSnapshot();
    requireThat(!snapshot.latest || !from, 'INVALID_ARGUMENT', '--from is only used to seed an empty prefix');
    const branch = snapshot.latest?.branch ?? from;
    requireThat(branch, 'SEED_REQUIRED', 'No published version; use start --from <remote-branch>');
    const sha = snapshot.refs.get(`refs/heads/${branch}`);
    requireThat(sha, 'VERSION_NOT_FOUND', 'Seed or latest branch is unavailable');
    if (adopt) requireThat(git(this.root, ['rev-parse', 'HEAD']).trim() === sha, 'BASE_OUTDATED', 'Adoption requires HEAD to equal the selected remote baseline; preserve and reapply work otherwise');
    const workBranch = `codex/eharness-${randomUUID()}`;
    if (dryRun) return { base: sha, baseVersion: branch, workBranch, dryRun };
    this.fetchBranch(branch, sha);
    git(this.root, ['switch', '-c', workBranch, sha]);
    const session: Session = { schema: 1, settings: snapshot.settings, base: sha, baseVersion: snapshot.latest?.branch ?? null,
      channel: snapshot.channel, branch: workBranch, startedAt: new Date().toISOString() };
    this.save(session);
    return session;
  }
  sync(version?: string, dryRun = false) {
    this.clean(); this.ensureNoUnpublishedWork();
    const snapshot = this.remoteSnapshot();
    const target = version ? snapshot.versions.find(v => v.branch === version) : snapshot.latest;
    requireThat(target, 'VERSION_NOT_FOUND', 'No matching published version');
    const result = { ...target, submodules: 'pinned commits', dryRun };
    if (dryRun) return result;
    this.fetchBranch(target.branch, target.sha);
    // Explicit checkout semantics avoid configured merge/rebase update procedures.
    git(this.root, ['switch', '--detach', '--recurse-submodules', target.sha]);
    if (existsSync(this.stateFile)) unlinkSync(this.stateFile);
    git(this.root, ['submodule', 'update', '--init', '--recursive', '--checkout']);
    return result;
  }
  diff() {
    const session = this.session();
    return { base: session?.base ?? git(this.root, ['rev-parse', 'HEAD']).trim(),
      patch: git(this.root, ['diff', session?.base ?? 'HEAD', '--']),
      untracked: git(this.root, ['ls-files', '--others', '--exclude-standard']) };
  }
  publish(message: string, files: string[], all: boolean, dryRun = false) {
    const session = this.session();
    requireThat(session, 'NO_SESSION', 'Run start before publishing');
    requireThat(JSON.stringify(session.settings) === JSON.stringify(this.settings()), 'CONFIG_CHANGED', 'Restore the settings used at start');
    requireThat(git(this.root, ['symbolic-ref', '--short', 'HEAD']).trim() === session.branch, 'WRONG_BRANCH', 'Return to the recorded evolution branch');
    let snapshot = this.remoteSnapshot();
    const pending = session.pending;
    if (session.published) {
      requireThat(snapshot.refs.get(`refs/heads/${session.published.version}`) === session.published.sha, 'PUBLISH_UNCONFIRMED', 'Previously published branch is missing or changed');
      return { ...session.published, alreadyPublished: true };
    }
    if (pending && snapshot.refs.get(`refs/heads/${pending.version}`) === pending.sha) {
      requireThat(snapshot.channel === pending.sha || snapshot.versions.some(v => v.sha === pending.sha), 'CHANNEL_DIVERGED', 'Cannot confirm publication');
      session.published = { version: pending.version, sha: pending.sha }; this.save(session);
      return { ...session.published, recovered: true, remote: session.settings.remote };
    }
    requireThat(snapshot.channel === session.channel && (snapshot.latest?.sha ?? session.base) === session.base &&
      (snapshot.latest?.branch ?? null) === session.baseVersion, 'BASE_OUTDATED', 'Latest version changed; preserve this work and reapply its intent on the latest snapshot', { base: session.baseVersion, latest: snapshot.latest });
    const stagedPaths = git(this.root, ['diff', '--cached', '--name-only', '-z']).split('\0').filter(Boolean);
    requireThat(stagedPaths.every(staged => !pending && (all || files.some(file => {
      const selected = path.posix.normalize(file.replaceAll('\\', '/')).replace(/\/$/, '');
      return staged === selected || staged.startsWith(selected + '/');
    }))), 'STAGED_CHANGES', 'Existing staged paths outside the explicit selection must be reviewed and unstaged before publish', { stagedPaths });
    requireThat(message.trim(), 'MESSAGE_REQUIRED', 'A change summary is required');
    const validation = check(this.root);
    requireThat(validation.passed, 'CHECK_FAILED', 'Harness structure check failed', validation);
    if (!pending) {
      requireThat(git(this.root, ['rev-parse', 'HEAD']).trim() === session.base, 'UNEXPECTED_COMMIT', 'Let publish create the evolution commit; existing commits are preserved');
      requireThat(all !== (files.length > 0), 'FILES_REQUIRED', 'Select repeated --file paths or explicitly use --all');
      for (const file of files) requireThat(file && !file.startsWith('-') && !path.isAbsolute(file) && !file.split(/[\\/]/).includes('..') && !file.startsWith(':') && file !== '.', 'INVALID_PATH', 'Use repository-relative literal file/directory paths; use --all for the entire repository');
      const version = nextVersion(snapshot.settings.prefix, snapshot.versions, snapshot.settings.timezone);
      if (dryRun) return { version, base: session.base, files: all ? ['<all changes>'] : files, validation, dryRun };
      git(this.root, ['--literal-pathspecs', 'add', '-A', '--', ...(all ? ['.'] : files)]);
      requireThat(git(this.root, ['diff', '--cached', '--name-only']), 'NO_CHANGES', 'Selected paths contain no changes');
      const staged = check(this.root, git(this.root, ['write-tree']).trim());
      requireThat(staged.passed, 'CHECK_FAILED', 'Selected snapshot is incomplete; staged files are preserved for inspection', staged);
      try { git(this.root, ['commit', '-m', message]); }
      catch (error) { throw new HarnessError('COMMIT_FAILED', 'Commit failed; selected changes remain staged for inspection', error instanceof HarnessError ? error.details : String(error)); }
      session.pending = { version, sha: git(this.root, ['rev-parse', 'HEAD']).trim(), expectedChannel: snapshot.channel };
      this.save(session);
    } else {
      requireThat(git(this.root, ['rev-parse', 'HEAD']).trim() === pending.sha, 'UNEXPECTED_COMMIT', 'Pending publication commit changed');
      if (dryRun) return { ...pending, dryRun };
    }
    const candidate = session.pending!;
    const committed = check(this.root, candidate.sha);
    requireThat(committed.passed, 'CHECK_FAILED', 'Committed snapshot failed validation; commit is preserved', committed);
    try {
      git(this.root, ['push', '--atomic', '--recurse-submodules=check', `--force-with-lease=${snapshot.headRef}:${candidate.expectedChannel}`,
        `--force-with-lease=refs/heads/${candidate.version}:`, snapshot.settings.remote,
        `${candidate.sha}:refs/heads/${candidate.version}`, `${candidate.sha}:${snapshot.headRef}`]);
    } catch (error) {
      // An interrupted response can still mean that the server accepted the transaction.
      try {
        snapshot = this.remoteSnapshot();
        if (snapshot.refs.get(`refs/heads/${candidate.version}`) === candidate.sha) {
          session.published = { version: candidate.version, sha: candidate.sha }; this.save(session);
          return { ...session.published, recovered: true, remote: session.settings.remote };
        }
        if (snapshot.channel !== session.channel || snapshot.latest?.branch !== session.baseVersion && !!snapshot.latest) {
          throw new HarnessError('BASE_OUTDATED', 'Another publisher won; local commit and evolution state are preserved');
        }
      } catch (inspection) { if (inspection instanceof HarnessError && inspection.code === 'BASE_OUTDATED') throw inspection; }
      throw new HarnessError('PUBLISH_UNCONFIRMED', 'Push was not confirmed; retry publish to reconcile remote state. Local commit is preserved', error instanceof HarnessError ? error.details : String(error));
    }
    snapshot = this.remoteSnapshot();
    requireThat(snapshot.refs.get(`refs/heads/${candidate.version}`) === candidate.sha, 'PUBLISH_UNCONFIRMED', 'Remote version could not be confirmed; retry publish');
    session.published = { version: candidate.version, sha: candidate.sha }; this.save(session);
    return { ...session.published, remote: session.settings.remote, validation };
  }
}
