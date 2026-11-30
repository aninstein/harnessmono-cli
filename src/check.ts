import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { parse } from 'smol-toml';
import { git } from './git.js';

export interface Issue { code: string; path: string; message: string }
export interface CheckResult { passed: boolean; errors: Issue[]; warnings: Issue[]; filesChecked: number }
export function check(root: string, revision?: string): CheckResult {
  const errors: Issue[] = [], warnings: Issue[] = [];
  const add = (code: string, file: string, message: string) => errors.push({ code, path: file, message });
  const listing = revision ? git(root, ['ls-tree', '-rz', revision]) : git(root, ['ls-files', '--stage', '-z']);
  const records = listing.split('\0').filter(Boolean).map(line => {
    const split = line.indexOf('\t');
    return { file: line.slice(split + 1), mode: line.slice(0, 6), sha: line.slice(0, split).split(' ')[revision ? 2 : 1] };
  });
  const modules = records.filter(r => r.mode === '160000').map(r => r.file);
  const symlinks = new Set(records.filter(r => r.mode === '120000').map(r => r.file));
  const insideModule = (f: string) => modules.some(m => f === m || f.startsWith(m + '/'));
  const files = revision ? records.map(r => r.file) : [...new Set(git(root, ['ls-files', '--cached', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean))]
    .filter(f => existsSync(path.join(root, f)));
  const managed = files.filter(f => !insideModule(f) && !f.split('/').some(p => p.startsWith('.')));
  const fileSet = new Set(files);
  const dirs = new Set(['']);
  for (const file of files) {
    let dir = path.posix.dirname(file);
    while (dir !== '.') { dirs.add(dir); dir = path.posix.dirname(dir); }
  }
  const has = (file: string) => fileSet.has(file) || dirs.has(file);
  const content = (file: string) => revision ? git(root, ['show', `${revision}:${file}`]) : readFileSync(path.join(root, file), 'utf8');
  const safeContent = (file: string) => {
    if (symlinks.has(file) || (!revision && lstatSync(path.join(root, file)).isSymbolicLink())) {
      add('SYMLINK_CONTENT', file, 'Managed content cannot use symbolic links'); return '';
    }
    return content(file);
  };
  function toml(file: string): any {
    try { return parse(safeContent(file)); }
    catch (error) { add('INVALID_TOML', file, String(error)); return undefined; }
  }
  for (const file of ['AGENTS.md', 'harness-mono.toml', 'Index.md', 'readme.md', 'log.md']) if (!has(file)) add('MISSING_ENTRY', file, 'Required Harness entry is missing');
  const manifest = has('harness-mono.toml') ? toml('harness-mono.toml') : undefined;
  if (manifest) {
    if (manifest.schema_version !== 1) add('UNSUPPORTED_SCHEMA', 'harness-mono.toml', 'Expected schema_version = 1');
    if (!manifest.repository?.http_url || !manifest.repository?.ssh_url) add('REPOSITORY_IDENTITY', 'harness-mono.toml', 'Both repository URLs are required');
    if (!manifest.owner?.name || !manifest.owner?.emails?.length || !manifest.business_line?.name) warnings.push({ code: 'BUSINESS_CONFIG_INCOMPLETE', path: 'harness-mono.toml', message: 'Owner or business line is incomplete; not ready as a business-line role' });
  }
  const managedDirs = new Set(['']);
  for (const file of managed) {
    let dir = path.posix.dirname(file);
    while (dir !== '.') { managedDirs.add(dir); dir = path.posix.dirname(dir); }
  }
  const links = (text: string) => [...text.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)].map(m => m[1]);
  for (const dir of managedDirs) {
    for (const name of ['Index.md', 'readme.md', 'log.md']) {
      const file = path.posix.join(dir, name);
      if (!has(file)) add('MISSING_WIKI', file, 'Managed directory requires Wiki documents');
    }
    const index = path.posix.join(dir, 'Index.md');
    if (!has(index)) continue;
    const entries = new Set(files.filter(f => path.posix.dirname(f) === (dir || '.')).map(f => path.posix.basename(f)));
    for (const child of managedDirs) if (child && path.posix.dirname(child) === (dir || '.')) entries.add(path.posix.basename(child));
    const targets = links(safeContent(index)).map(t => t.replace(/^\.\//, '').split('/')[0]);
    for (const entry of entries) if (!targets.includes(entry)) add('INDEX_MISSING', index, `Missing direct entry: ${entry}`);
  }
  for (const file of managed.filter(f => f.endsWith('.md'))) {
    const text = safeContent(file).replace(/^(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1[^\n]*$/gm, '');
    for (let target of links(text)) {
      target = target.split('#')[0];
      if (!target || /^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
      try { target = decodeURIComponent(target); } catch { add('INVALID_LINK', file, target); continue; }
      const normalized = path.posix.normalize(path.posix.join(path.posix.dirname(file), target)).replace(/\/$/, '');
      if (path.posix.isAbsolute(target) || normalized === '..' || normalized.startsWith('../') || target.includes('\\')) { add('LINK_ESCAPE', file, target); continue; }
      if (insideModule(normalized)) continue;
      if (!has(normalized) || [...symlinks].some(s => normalized === s || normalized.startsWith(s + '/'))) add('BROKEN_LINK', file, target);
    }
  }
  const ids = new Set<string>();
  for (const file of managed.filter(f => /^agents\/[^/]+\/role\.toml$/.test(f))) {
    const role = toml(file); if (!role) continue;
    const dir = path.posix.dirname(file);
    if (role.category === 'business-line') {
      const mount = role.harness;
      if (typeof mount !== 'string' || !/^resources\/harnesses\/[^/]+$/.test(mount) || !modules.includes(mount)) add('INVALID_HARNESS_REFERENCE', file, 'Business-line role must reference a registered Harness gitlink');
      else {
        const registered = git(root, ['config', ...(revision ? ['--blob', `${revision}:.gitmodules`] : ['--file', '.gitmodules']), '--get-regexp', '^submodule\\..*\\.path$'], true);
        if (!registered.split('\n').some(l => l.slice(l.indexOf(' ') + 1) === mount)) add('INVALID_HARNESS_REFERENCE', file, 'Path is missing from .gitmodules');
        const kind = role.harness_kind ?? 'standard';
        let entries: string[] = [];
        if (kind === 'standard') {
          entries = ['harness-mono.toml', 'AGENTS.md', 'Index.md'];
        } else if (kind === 'custom') {
          if (typeof role.name !== 'string' || !role.name.trim() ||
              typeof role.description !== 'string' || !role.description.trim() ||
              !Array.isArray(role.emails) || !role.emails.length ||
              role.emails.some((email: unknown) => typeof email !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.endsWith('@example.com'))) {
            add('INCOMPLETE_ROLE', file, 'Custom business-line roles require a name, scope and owner emails');
          }
          if (typeof role.entry !== 'string' || !role.entry.endsWith('.md') ||
              role.entry.split('/').some((part: string) => !part || part === '.' || part === '..' || /[\\:*?"<>|]/.test(part))) {
            add('INVALID_HARNESS_REFERENCE', file, 'Custom entry must be a relative Markdown path within the submodule');
          } else {
            entries = [role.entry];
          }
        } else {
          add('INVALID_HARNESS_REFERENCE', file, 'Unknown business-line kind');
        }
        const mountRoot = path.join(root, mount);
        for (const name of entries) {
          const entry = path.join(mountRoot, name);
          if (!existsSync(entry) || !statSync(entry).isFile() ||
              !realpathSync(entry).startsWith(realpathSync(mountRoot) + path.sep) ||
              !realpathSync(mountRoot).startsWith(realpathSync(root) + path.sep)) {
            add('SUBMODULE_NOT_READY', mount, `Missing or invalid ${name}; initialize the pinned submodule`);
          }
        }
      }
    } else {
      if (!['basic-capability', 'virtual-team', 'business-expert'].includes(role.category)) add('INVALID_ROLE_CATEGORY', file, 'Unknown role category');
      for (const field of ['id', 'name', 'description']) if (typeof role[field] !== 'string' || !role[field].trim()) add('INCOMPLETE_ROLE', file, `Missing ${field}`);
      if (!Array.isArray(role.emails) || !role.emails.length || role.emails.some((e: unknown) => typeof e !== 'string' || !e.includes('@') || /example\.(com|org)/.test(e))) add('INCOMPLETE_ROLE', file, 'Real owner emails are required');
      if (ids.has(role.id)) add('DUPLICATE_ROLE_ID', file, role.id); ids.add(role.id);
      for (const name of ['agent.md', 'skills', 'workflow', 'memory/knowledge', 'memory/experience']) if (!has(path.posix.join(dir, name))) add('INCOMPLETE_ROLE', file, `Missing ${name}`);
    }
  }
  return { passed: errors.length === 0, errors, warnings, filesChecked: managed.length };
}
