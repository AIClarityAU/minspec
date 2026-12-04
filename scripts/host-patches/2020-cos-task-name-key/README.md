# Host patch: one standing task per name in `cos.py task` (#2020)

**Status: staged, NOT applied.** Delete this directory once applied.

Apply on the host: `bash scripts/host-patches/2020-cos-task-name-key/apply.sh`

## What was established

- The `tasks` container is a **dict**, so two rows can never share the same stored key.
- Reproduced against the installed `cos.py` with a temp state file: keys that differ only by a
  trailing space print as identical rows; so do names over 24 characters sharing a prefix.
- **Not established:** what produced the three rows seen on 2026-09-21. On 2026-12-02 the live
  state held one `session-collisions` key, no key that this patch would rewrite, and no two keys
  sharing their first 24 characters. The excerpt in the issue may also have been three listings
  concatenated (every `task` call, including `--done`, reprints the table); unverified.

## Root cause

Root cause: `cmd_task` used the raw `--add` string as the dict key, so names that look the same
became separate tasks, and it cut printed names at 24 characters; nothing normalised or rejected
a look-alike key.

## Fix

- `task_key`: trims and collapses whitespace, drops control/format characters. Used by `--add`,
  `--done` and `--remove`; a name with nothing visible is refused (exit 2).
- `load_tasks`: folds rows already stored under look-alike keys (shortest period, newest
  discharge, earliest creation, every distinct note). `tick` and `task` both read through it.
- Names print in full.

Letter case and look-alike letters from other alphabets are not folded: they are not shown to
have occurred. The pre-existing read-then-write of `tasks` outside the state lock is unchanged;
it can lose an update but cannot create a second row.

Rejected: renderer-only fix (leaves the writer unguarded); deleting extra rows (loses notes).
