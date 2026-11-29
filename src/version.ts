import { createHash } from 'node:crypto';
import { requireThat } from './git.js';

export interface Version { branch: string; sha: string; date: string; sequence: number }
export function channelRef(prefix: string): string {
  return `refs/heads/eharness-channels/${createHash('sha256').update(prefix).digest('hex')}`;
}
export function parseVersion(branch: string, sha: string, prefix: string): Version | undefined {
  if (!branch.startsWith(prefix + '/')) return;
  const match = /^(\d{8})-([1-9]\d*)$/.exec(branch.slice(prefix.length + 1));
  if (!match) return;
  const date = match[1];
  const calendar = `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}`;
  const parsed = new Date(calendar + 'T00:00:00Z');
  if (!Number.isFinite(+parsed) || parsed.toISOString().slice(0, 10) !== calendar) return;
  const sequence = Number(match[2]);
  if (!Number.isSafeInteger(sequence)) return;
  return { branch, sha, date, sequence };
}
export function compareVersions(a: Version, b: Version): number {
  return a.date.localeCompare(b.date) || a.sequence - b.sequence;
}
export function dateInZone(timezone: string, now = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(now);
  return ['year', 'month', 'day'].map(type => parts.find(p => p.type === type)!.value).join('');
}
export function nextVersion(prefix: string, versions: Version[], timezone: string): string {
  const date = dateInZone(timezone);
  const latest = versions.at(-1);
  requireThat(!latest || latest.date <= date, 'CLOCK_BEHIND', 'Local date precedes the latest published date');
  const sequence = latest?.date === date ? latest.sequence + 1 : 1;
  requireThat(Number.isSafeInteger(sequence), 'SEQUENCE_OVERFLOW', 'Version sequence is too large');
  return `${prefix}/${date}-${sequence}`;
}
