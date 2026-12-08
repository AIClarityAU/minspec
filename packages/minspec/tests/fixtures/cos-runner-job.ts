/**
 * A REAL runner job record (#4363 / #4364), kept verbatim as the producer wrote it.
 *
 * Producer: ~/.claude/scripts/cos-runner/cos-runner-job.sh (outside this repo; absent in
 * CI). Its start command writes <jobs>/<id>/job.json at line ~451-455 with
 * `json.dump({"id", "pid": int(pid), "proc_start": st, ..., "cwd", "worktree": wt or None,
 * "branch": branch or None, ...}, indent=1)`, and records `proc_start` at line ~163 as
 * `awk '{print $22}' /proc/<pid>/stat` (field 22 of a WHITESPACE split, not a parse after
 * the comm's closing paren). It decides "running" at line ~170 by recomputing that value.
 *
 * This record was read from a finished job on 2026-12-08 (runner measurement, read-only).
 * Do not edit it to suit a test: its value is that it is the producer's own shape, so a
 * test built on it fails if remediate-pr.sh's reader drifts from that shape.
 */
export const COS_RUNNER_JOB_RECORD =
  '{"id": "fix4363-1208", "pid": 2031377, "proc_start": "131123552", "model": "opus", "profile": "auto", "timeout_s": 3600, "cwd": "/home/jason/code/.worktrees/MinSpecPro/fix4363-1208", "worktree": "MinSpecPro/fix4363-1208", "branch": "cos/fix4363-1208", "base_sha": "e801fce43d695671ffc364dbdfa79f38d7840bd7", "base_fetched": "yes", "brief_sha256": "20a2fad1db7ca45a53f2d8d91cb05d5286882d28937aced2ef16ab8839aeabbb", "load_check": "load 6.07 on 12 CPUs (0.51 per CPU, limit 8); memory available 10854 MB (floor 2048 MB)", "started_at": 1796726426, "started_iso": "2026-12-08T10:40:26Z"}';
