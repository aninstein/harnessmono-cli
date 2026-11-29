# eHarness CLI

TypeScript CLI for publishing complete Harness snapshots as `<prefix>/YYYYMMDD-N` branches. The command is **eHarness**. Node.js 22+ and Git are required.

The root Harness Agent calls Mono's `agents/branch-manager/` role. Its core instructions live exclusively at `agents/branch-manager/skills/self-evolving/SKILL.md`. This npm package supplies deterministic commands, not another copy of the Skill or an Agent runtime.

## Build and install

```sh
npm ci
npm test
npm pack
npm install -g ./eharness-cli-0.1.0.tgz
eHarness --version
```

These instructions install a locally built package. No public npm registry release is assumed. The repository's existing license applies.

## Prepare, improve, publish

Run from anywhere with an explicit Harness root. The repository must already be cloned and have a configured remote and Git commit identity.

```sh
eHarness --cwd /path/to/harness config set prefix self-evolving --json
# Only the first evolution of an empty prefix needs --from:
eHarness --cwd /path/to/harness start --from main --json
# The responsible Agent edits capabilities and maintains Wiki documents here.
eHarness --cwd /path/to/harness diff --json
eHarness --cwd /path/to/harness check --json
eHarness --cwd /path/to/harness publish -m "Add a capability" --file agents/example --file agents/Index.md --dry-run --json
eHarness --cwd /path/to/harness publish -m "Add a capability" --file agents/example --file agents/Index.md --json
```

Later evolutions use `start` without `--from`. Use `start --adopt` only to retain existing unstaged edits on the exact selected remote baseline; an empty prefix also needs `--from`. If HEAD differs from latest, keep the original workspace and reapply the changes in a new clone/worktree. Existing staged changes are never silently included.

File paths are literal paths relative to the repository root, including when invoked from a nested directory. Repeat `--file` for every selected file/directory, or explicitly choose `--all`; do not combine them. Selected changes are staged and committed. Existing staged paths must fall entirely within that explicit selection; unrelated staged content is rejected. This also supports the files staged automatically by `git submodule add`. Unselected work is preserved. Check failures and failed commits preserve the index for inspection before retry.

## Commands

| Command | Result |
| --- | --- |
| `status` | Local HEAD, changes, settings, session and remote latest |
| `latest` | Current prefix's latest remote snapshot, or null |
| `versions` | Remote snapshots sorted by date and numeric sequence |
| `config [get]` | Prefix, remote and timezone |
| `config set <key> <value>` | Persist `prefix`, `remote` or `timezone` locally |
| `start [--from <branch>] [--adopt]` | Create a private evolution branch and record its baseline |
| `diff` | Tracked diff against baseline and a separate untracked list |
| `check` | Validate manifest, role structure, Wiki coverage and local links |
| `publish -m <summary> (--file <path> ... \| --all)` | Validate, commit and publish selected changes |
| `sync` | Adopt latest snapshot without merging |
| `use <full-version-branch>` | Adopt an exact historical snapshot |

All commands accept `--cwd` and `--json`. Mutating commands accept `--dry-run`. JSON is a single object `{ "ok": true, "command": "...", "data": ... }`; failures return `{ "ok": false, "command": "...", "error": { "code": "...", "message": "...", "details": ... } }` with exit code 1. There are no interactive prompts. Git credentials must already be configured; Git terminal prompting is disabled.

## Version and concurrency protocol

- Default prefix: `self-evolving`; default timezone: `Asia/Shanghai`; default remote: `origin`. Prefixes are independent, not automatically inherited across repositories.
- Published branch names are full snapshots. Sequence starts at 1 each day; `-10` follows `-9`. Invalid dates and noncanonical sequences are ignored. A local date behind the latest published date is rejected.
- Work happens on `codex/eharness-<uuid>`. Final version is allocated at publish time. Successful snapshots are not subsequently updated by this CLI.
- Each prefix has an internal `refs/heads/eharness-channels/<sha256(prefix)>` pointer, shown by `status`. A single atomic push creates the version ref only if absent and updates the pointer only if it still has the exact recorded value. These are not user-facing version branches.
- Publishers must share this protocol. Manual updates/deletions and direct Git pushes can bypass it; remote ref protection is a hosting policy, not enforced by local documentation. Pointer/branch divergence is rejected.
- A stale baseline is rejected. Renaming a stale snapshot does not integrate another contribution; an Agent must reapply the intended changes on latest and verify them. No automatic merge/rebase is performed.
- The remote must support atomic push. There is no non-atomic fallback. The tool never force-updates a published snapshot ref.

Settings use local Git configuration (`eharness.prefix`, `eharness.remote`, `eharness.timezone`). Session state, pending publication and the worktree lock use `git rev-parse --git-path eharness-state.json` and its `.lock` companion, so linked worktrees have separate sessions. An active session prevents settings changes and snapshot switching.

## Recovery and boundaries

- `BASE_OUTDATED`: local changes/commit survive. Keep that workspace, create another from latest, and reapply the improvement with an Agent. Do not remove state or overwrite the winner.
- `PUBLISH_UNCONFIRMED`: the commit and candidate version survive. Retry `publish -m "summary"` in the same workspace. The CLI first checks whether that exact version/SHA already exists, avoiding duplicate commits and versions.
- `WORKSPACE_LOCKED`: inspect the owning process and local state before manually recovering a stale lock. Do not automatically delete locks.
- Git commit and session-file write are not a single transaction. An interruption between them requires inspection of HEAD, its parent and session state; unexpected commits are preserved and rejected rather than guessed into publication.
- `sync`/`use` reject edits, active sessions and unpublished branch/detached commits. They checkout recorded submodule commits with explicit checkout semantics, never submodule remote latest. Network failure during submodule initialization can leave the parent switched; inspect and retry. No reset/clean is used.
- Publish checks the working tree, the selected index tree and the resulting commit. Git additionally checks submodule commit availability during push. Child Harnesses must be published before a parent records their gitlinks; automatic cascading is not implemented.
- `check` respects gitlink boundaries, does not rewrite external code, and reports incomplete root business configuration as a warning. It checks structure and references, not semantic correctness, real role execution or Task acceptance. Task changes still use Mono's Task Manager protocol.
- Version branches accumulate deliberately. This release does not delete historical versions, install plugins, execute models, or manage Task states.

## Development verification

`npm test` builds TypeScript and runs integration tests against isolated temporary Git remotes and working copies. It does not commit or push either development repository. Tests exercise competing publishers, exact file selection, stale bases, local-work preservation, dry runs, historical snapshots and recovery.
