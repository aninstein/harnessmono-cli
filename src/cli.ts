#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { Harness } from './core.js';
import { HarnessError, requireThat } from './git.js';
import { check } from './check.js';

const help = `eHarness 0.1.0 — Harness snapshot management

Usage: eHarness <command> [options]
  status                     Repository, remote latest, changes and evolution state
  latest                     Latest published version of the configured prefix
  versions                   Published versions in numeric order
  config [get]               Show local settings
  config set <key> <value>   Set prefix, remote or timezone
  start [--from main] [--adopt] Begin from latest, or adopt edits on that exact base
  diff                       Tracked patch and untracked file list
  check                      Check Harness structure, roles, Wiki and links
  publish -m <summary> (--file <path> ... | --all)
                             Commit selected changes and atomically publish
  sync                       Adopt latest published snapshot
  use <version>              Adopt an exact published snapshot

Options: --cwd <directory> --json --dry-run --help --version
All paths passed to --file are literal paths relative to the repository root.
Read-only commands query the remote without fetching or changing the worktree.
Self Evolving instructions live in Mono agents/branch-manager/skills/self-evolving/SKILL.md.
`;

let command = 'help';
let json = process.argv.includes('--json');
try {
  const { values, positionals } = parseArgs({
    allowPositionals: true, strict: true,
    options: {
      cwd: { type: 'string' }, json: { type: 'boolean' }, 'dry-run': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' }, version: { type: 'boolean', short: 'v' },
      from: { type: 'string' }, adopt: { type: 'boolean' }, message: { type: 'string', short: 'm' },
      file: { type: 'string', multiple: true }, all: { type: 'boolean' },
    },
  });
  json = !!values.json;
  command = positionals[0] ?? 'help';
  if (values.version) { process.stdout.write(json ? JSON.stringify({ ok: true, data: { version: '0.1.0' } }) + '\n' : '0.1.0\n'); }
  else if (values.help || command === 'help') { process.stdout.write(json ? JSON.stringify({ ok: true, data: { help } }) + '\n' : help); }
  else {
    const allowed = ['status', 'latest', 'versions', 'config', 'start', 'diff', 'check', 'publish', 'sync', 'use'];
    requireThat(allowed.includes(command), 'INVALID_ARGUMENT', `Unknown command: ${command}`);
    requireThat(!values.from || command === 'start', 'INVALID_ARGUMENT', '--from applies only to start');
    requireThat(!values.adopt || command === 'start', 'INVALID_ARGUMENT', '--adopt applies only to start');
    requireThat(!(values.message || values.file || values.all) || command === 'publish', 'INVALID_ARGUMENT', 'Publication options apply only to publish');
    const dryRun = !!values['dry-run'];
    const h = new Harness(values.cwd ?? process.cwd());
    const rest = positionals.slice(1);
    if (command !== 'config') requireThat(rest.length === (command === 'use' ? 1 : 0), 'INVALID_ARGUMENT', 'Unexpected or missing positional argument');
    let data: unknown;
    switch (command) {
      case 'status': data = h.status(); break;
      case 'latest': data = h.remoteSnapshot().latest; break;
      case 'versions': data = h.remoteSnapshot().versions; break;
      case 'config':
        if (!rest.length || rest[0] === 'get' && rest.length === 1) data = h.settings();
        else {
          requireThat(rest[0] === 'set' && rest.length === 3, 'INVALID_ARGUMENT', 'Use config set <key> <value>');
          data = h.locked(() => h.configure(rest[1], rest[2], dryRun));
        }
        break;
      case 'start': data = h.locked(() => h.start(values.from, dryRun, !!values.adopt)); break;
      case 'diff': data = h.diff(); break;
      case 'check': {
        const result = check(h.root);
        requireThat(result.passed, 'CHECK_FAILED', 'Harness structure check failed', result);
        data = result; break;
      }
      case 'publish':
        requireThat(values.message, 'MESSAGE_REQUIRED', 'Use publish -m <summary>');
        data = h.locked(() => h.publish(values.message!, values.file ?? [], !!values.all, dryRun)); break;
      case 'sync': data = h.locked(() => h.sync(undefined, dryRun)); break;
      case 'use': data = h.locked(() => h.sync(rest[0], dryRun)); break;
    }
    process.stdout.write(JSON.stringify({ ok: true, command, data }, null, json ? undefined : 2) + '\n');
  }
} catch (error) {
  const known = error instanceof HarnessError;
  const output = { ok: false, command, error: {
    code: known ? error.code : 'INVALID_ARGUMENT', message: error instanceof Error ? error.message : String(error),
    ...(known && error.details !== undefined ? { details: error.details } : {}),
  } };
  (json ? process.stdout : process.stderr).write(JSON.stringify(output, null, json ? undefined : 2) + '\n');
  process.exitCode = 1;
}
