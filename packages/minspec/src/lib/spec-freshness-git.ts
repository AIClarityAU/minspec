/**
 * The local git reader behind spec freshness - SPEC-134 (specify just in time) FR-15 to FR-17.
 *
 * It gathers what `assessFreshness` (`@aiclarity/shared`) decides on. It makes no decision
 * itself, and it never throws: a failed read becomes a named reason, which reads `unknown`.
 *
 * RULES:
 *   - LOCAL AND READ-ONLY. No command here fetches. In a partial clone, reading an object can
 *     fetch it over the network, and git before 2.44 has no switch to stop that. So the clone
 *     type is read from git config first, and a partial clone stops before any object is read.
 *     Optional locks are off, so `status` does not rewrite the index.
 *   - A FIXED NUMBER OF PROCESSES, however many specs there are. History is read once and
 *     walked in memory, and one `cat-file --batch` process serves every object.
 *   - ASYNCHRONOUS, and off unless the caller asks (`buildCheckedArtifactGraph`). Activation
 *     never asks (FR-17).
 *   - THE WORKING TREE COUNTS. A file is changed if it differs between the baseline and HEAD,
 *     or has uncommitted edits. Targets are read from disk.
 *
 * The baseline is always derived for now: no recorded baseline exists yet (FR-15, FR-19).
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { assessFreshness, specHash, type Freshness, type FreshnessFile, type FreshnessTarget } from '@aiclarity/shared';

/** One approved, unbuilt spec to check. */
export interface FreshnessRequest {
  readonly id: string;
  /** Absolute path of the spec file that approval covers. */
  readonly specFile: string;
  /** Paths from `implements:` and `affects:`, relative to the project root. */
  readonly files: readonly string[];
  readonly targets: readonly FreshnessRequestTarget[];
  /** What the frontmatter itself left unreadable or unsaid. */
  readonly problems: readonly string[];
}

/** A `depends_on` id, with its absolute file path, or why it has none. */
export type FreshnessRequestTarget =
  | { readonly id: string; readonly file: string }
  | { readonly id: string; readonly unreadable: string };

const TIMEOUT_MS = 30_000;
const MAX_OUTPUT_BYTES = 256 * 1024 * 1024;

/** A failed read whose message is the reason shown to the user. */
class Unreadable extends Error {}

// ─── Running git ─────────────────────────────────────────────────────────────

/** Variables that point git at another repository, as set inside a git hook. */
const REPO_ENV = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE',
  'GIT_PREFIX',
  'GIT_SHALLOW_FILE',
  'GIT_GRAFT_FILE',
];

function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of REPO_ENV) delete env[key];
  // GIT_NO_LAZY_FETCH needs git 2.44; it only backs up the partial-clone check.
  return { ...env, GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' };
}

interface Git {
  readonly cwd: string;
  readonly signal: AbortSignal;
}

function start(git: Git, args: readonly string[]): ChildProcessWithoutNullStreams {
  const child = spawn('git', ['-c', 'core.fsmonitor=false', ...args], {
    cwd: git.cwd,
    env: gitEnv(),
    signal: git.signal,
    windowsHide: true,
  });
  // Git may exit before it has read all of its input. The exit code reports that.
  child.stdin.on('error', () => undefined);
  child.stderr.resume();
  return child;
}

function run(git: Git, args: readonly string[], input = ''): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve, reject) => {
    const child = start(git, args);
    const chunks: Buffer[] = [];
    let size = 0;
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_OUTPUT_BYTES) {
        child.kill();
        reject(new Unreadable('the git history is too large to check'));
      } else {
        chunks.push(chunk);
      }
    });
    child.on('error', () => reject(new Unreadable('git could not be run')));
    child.on('close', (code) => resolve({ code, out: Buffer.concat(chunks).toString('utf-8') }));
    child.stdin.end(input);
  });
}

async function read(git: Git, args: readonly string[], input?: string): Promise<string> {
  const { code, out } = await run(git, args, input);
  if (code !== 0) throw new Unreadable(`git ${args[0]} failed`);
  return out;
}

/** One `git cat-file --batch` process that answers every object read, in order. */
class ObjectReader {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly waiting: { resolve(content: string | null): void; reject(e: Error): void }[] = [];
  private readonly cache = new Map<string, Promise<string | null>>();
  private buffer: Buffer = Buffer.alloc(0);
  private failure: Error | undefined;

  constructor(git: Git) {
    this.child = start(git, ['cat-file', '--batch']);
    this.child.stdout.on('data', (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.drain();
    });
    this.child.on('error', () => this.fail(new Unreadable('git could not be run')));
    this.child.on('close', () => this.fail(new Unreadable('git cat-file stopped early')));
  }

  /** The approval hash of an object (an id, or `<commit>:<path>`). Null when it is absent. */
  hash(name: string): Promise<string | null> {
    let found = this.cache.get(name);
    if (!found) {
      found = this.content(name).then((text) => (text === null ? null : specHash(text)));
      this.cache.set(name, found);
    }
    return found;
  }

  close(): void {
    this.child.stdin.end();
  }

  private content(name: string): Promise<string | null> {
    return new Promise((resolve, reject) => {
      if (this.failure) return reject(this.failure);
      this.waiting.push({ resolve, reject });
      this.child.stdin.write(`${name}\n`);
    });
  }

  private drain(): void {
    while (this.waiting.length > 0) {
      const eol = this.buffer.indexOf(0x0a);
      if (eol < 0) return;
      const header = this.buffer.toString('utf-8', 0, eol);
      const object = /^[0-9a-f]{40,64} blob (\d+)$/.exec(header);
      if (object) {
        const end = eol + 1 + Number(object[1]);
        if (this.buffer.length < end + 1) return; // content plus its closing newline
        const text = this.buffer.toString('utf-8', eol + 1, end);
        this.buffer = this.buffer.subarray(end + 1);
        this.waiting.shift()?.resolve(text);
      } else if (header.endsWith(' missing')) {
        this.buffer = this.buffer.subarray(eol + 1);
        this.waiting.shift()?.resolve(null);
      } else {
        this.fail(new Unreadable('git returned something that is not a file'));
        this.child.kill();
        return;
      }
    }
  }

  private fail(error: Error): void {
    this.failure ??= error;
    for (const w of this.waiting.splice(0)) w.reject(this.failure);
  }
}

// ─── The repository ──────────────────────────────────────────────────────────

interface Repo extends Git {
  readonly head: string;
  /** The project root relative to the repository root: '' or 'dir/'. */
  readonly prefix: string;
}

async function openRepo(rootDir: string, signal: AbortSignal): Promise<Repo> {
  const here: Git = { cwd: rootDir, signal };
  // FIRST, and from config alone: see LOCAL AND READ-ONLY above.
  const partial = await run(here, [
    'config',
    '--get-regexp',
    '^(extensions\\.partialclone|remote\\..*\\.(promisor|partialclonefilter))$',
  ]);
  if (partial.code === 0) {
    throw new Unreadable('this is a partial clone, where reading history could use the network');
  }
  if (partial.code !== 1) throw new Unreadable('git config could not be read');

  const where = await run(here, ['rev-parse', '--is-shallow-repository', '--show-prefix', '--show-toplevel']);
  if (where.code !== 0) throw new Unreadable('this folder is not in a git working tree');
  const [shallow, prefix, top] = where.out.split('\n');
  if (shallow !== 'false') throw new Unreadable('this is a shallow clone, so its history is incomplete');
  return { cwd: top, signal, prefix, head: await headOf({ cwd: top, signal }) };
}

async function headOf(git: Git): Promise<string> {
  const { code, out } = await run(git, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  if (code !== 0) throw new Unreadable('this repository has no commits');
  return out.trim();
}

// ─── History ─────────────────────────────────────────────────────────────────

interface History {
  readonly key: string;
  readonly parents: ReadonlyMap<string, readonly string[]>;
  /** Markdown path -> commit -> its object id after that commit, or null once deleted. */
  readonly changes: ReadonlyMap<string, ReadonlyMap<string, string | null>>;
  /** Commit -> the markdown files it deleted, each with its last object id. */
  readonly deleted: ReadonlyMap<string, readonly { path: string; oid: string }[]>;
}

/** The last history read. A commit's history never changes, so HEAD is the whole key. */
let cachedHistory: History | undefined;

/**
 * Read the commit graph, and every markdown change against each commit's FIRST parent.
 *
 * `git log -- <paths>` is not used: its history simplification drops merges that match one
 * parent, and those are needed to know which version each commit holds.
 */
async function readHistory(repo: Repo): Promise<History> {
  const key = `${repo.cwd}\0${repo.head}`;
  if (cachedHistory?.key === key) return cachedHistory;

  const parents = new Map<string, string[]>();
  for (const line of (await read(repo, ['rev-list', '--parents', repo.head])).split('\n')) {
    const [commit, ...rest] = line.split(' ');
    if (commit) parents.set(commit, rest);
  }

  const pairs = [...parents].map(([commit, p]) => (p.length > 0 ? `${commit} ${p[0]}` : commit));
  const raw = await read(
    repo,
    ['diff-tree', '--stdin', '--root', '-r', '-z', '--raw', '--no-abbrev', '--no-renames', '--', ':(top,glob)**/*.md'],
    `${pairs.join('\n')}\n`,
  );

  const changes = new Map<string, Map<string, string | null>>();
  const deleted = new Map<string, { path: string; oid: string }[]>();
  const fields = raw.split('\0');
  let commit = '';
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i];
    if (field === '') continue;
    if (!field.startsWith(':')) {
      commit = field;
      continue;
    }
    // ":<old mode> <new mode> <old id> <new id> <status>", then the path.
    const [, , oldId, newId] = field.split(' ');
    const file = fields[++i];
    const gone = /^0+$/.test(newId);
    let byCommit = changes.get(file);
    if (!byCommit) changes.set(file, (byCommit = new Map()));
    byCommit.set(commit, gone ? null : newId);
    if (gone) deleted.set(commit, [...(deleted.get(commit) ?? []), { path: file, oid: oldId }]);
  }

  cachedHistory = { key, parents, changes, deleted };
  return cachedHistory;
}

/** Answers "which object is at this path in this commit?" by following first parents. */
function versionReader(history: History): (commit: string, file: string) => string | null {
  const known = new Map<string, Map<string, string | null>>();
  return (commit, file) => {
    const changes = history.changes.get(file);
    if (!changes) return null;
    let memo = known.get(file);
    if (!memo) known.set(file, (memo = new Map()));
    const passed: string[] = [];
    let at: string | undefined = commit;
    let version: string | null = null;
    while (at !== undefined) {
      const found: string | null | undefined = memo.has(at) ? memo.get(at) : changes.get(at);
      if (found !== undefined) {
        version = found;
        break;
      }
      passed.push(at);
      at = history.parents.get(at)?.[0];
    }
    for (const c of passed) memo.set(c, version);
    return version;
  };
}

/**
 * The last commit that changed the spec's canonical content (FR-15).
 *
 * From HEAD, step to any parent that holds the same canonical content, and stop when none
 * does. Two cases would otherwise stop too late, hide the changes before that point, and
 * report a stale spec as fresh:
 *   - A MERGE. Stepping to the branch that wrote the text reaches the commit that wrote it,
 *     not the merge that brought it in.
 *   - A MOVE. A file added in the commit that deletes the same content elsewhere was moved,
 *     so the walk carries on from its old path. A merge can hide a move, and that reads as
 *     unreadable instead of being guessed.
 */
async function derivedBaseline(
  repo: Repo,
  history: History,
  objects: ObjectReader,
  specPath: string,
  now: string,
): Promise<string> {
  const versionAt = versionReader(history);
  let commit = repo.head;
  let file = specPath;
  let version = versionAt(commit, file);
  if (version === null) throw new Unreadable('the spec is not committed to git');
  if ((await objects.hash(version)) !== now) {
    throw new Unreadable("the spec's current text is not committed to git");
  }

  walk: for (;;) {
    const parents = history.parents.get(commit) ?? [];
    for (const parent of parents) {
      const before = versionAt(parent, file);
      if (before !== null && (before === version || (await objects.hash(before)) === now)) {
        commit = parent;
        version = before;
        continue walk;
      }
    }
    if (parents.length > 0 && versionAt(parents[0], file) === null) {
      for (const old of history.deleted.get(commit) ?? []) {
        if ((await objects.hash(old.oid)) === now) {
          commit = parents[0];
          file = old.path;
          version = old.oid;
          continue walk;
        }
      }
    }
    if (parents.length > 1 && parents.some((p) => versionAt(p, file) === null)) {
      throw new Unreadable(`its history could not be followed through merge ${commit.slice(0, 12)}`);
    }
    return commit;
  }
}

// ─── Owned files ─────────────────────────────────────────────────────────────

/** True when `inner` is `outer`, or is inside it. */
const within = (inner: string, outer: string): boolean => inner === outer || inner.startsWith(`${outer}/`);

interface WorkingTree {
  /** Paths with uncommitted changes, including untracked files. */
  readonly dirty: readonly string[];
  /** Tracked paths whose edits git was told to ignore. */
  readonly hidden: readonly { path: string; sparse: boolean }[];
  readonly submodules: readonly string[];
}

async function readWorkingTree(repo: Repo): Promise<WorkingTree> {
  const status = await read(repo, [
    'status',
    '--porcelain=v1',
    '-z',
    '--untracked-files=all',
    '--no-renames',
    '--ignore-submodules=all',
  ]);
  const hidden: { path: string; sparse: boolean }[] = [];
  const submodules: string[] = [];
  // "<tag> <mode> <id> <stage>\t<path>". `S` is skip-worktree; lower case is assume-unchanged.
  for (const entry of (await read(repo, ['ls-files', '-v', '-s', '-z'])).split('\0')) {
    const m = /^(\S) (\d+) \S+ \d\t([\s\S]+)$/.exec(entry);
    if (!m) continue;
    const [, tag, mode, file] = m;
    if (mode === '160000') submodules.push(file);
    if (tag === 'S' || tag !== tag.toUpperCase()) hidden.push({ path: file, sparse: tag.toUpperCase() === 'S' });
  }
  return {
    // "XY <path>": exactly two status characters and a space, either of which may be blank.
    dirty: status.split('\0').filter((e) => e.length > 3).map((e) => e.slice(3)),
    hidden,
    submodules,
  };
}

/** An owned path relative to the repository root, or why it cannot be compared. */
function ownedPath(repo: Repo, declared: string): { path: string } | { unreadable: string } {
  if (/[*?{}]/.test(declared)) return { unreadable: 'a pattern, not a path' };
  const slashed = declared.replace(/\\/g, '/');
  const full = path.posix.normalize(`${repo.prefix}${slashed}`).replace(/\/+$/, '');
  if (slashed.startsWith('/') || full === '..' || full.startsWith('../') || /[\0\n]/.test(full)) {
    return { unreadable: 'not a path in this repository' };
  }
  if (full === '' || full === '.') return { unreadable: 'names the whole repository' };
  return { path: full };
}

function onDisk(repo: Repo, file: string): boolean {
  try {
    fs.lstatSync(path.join(repo.cwd, ...file.split('/')));
    return true;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw new Unreadable('could not be read from disk');
  }
}

function compareFile(
  repo: Repo,
  tree: WorkingTree,
  declared: string,
  file: string,
  atBaseline: string | null,
  atHead: string | null,
): FreshnessFile {
  if (tree.submodules.some((s) => within(file, s) || within(s, file))) {
    return { path: declared, unreadable: 'in a submodule, or contains one' };
  }
  if (atBaseline !== atHead) return { path: declared, changed: true };
  if (tree.dirty.some((d) => within(d, file))) return { path: declared, changed: true };
  // Status lists a separate repository inside this one as a single "dir/" entry.
  if (tree.dirty.some((d) => d.endsWith('/') && file.startsWith(d))) {
    return { path: declared, unreadable: 'inside a separate git repository' };
  }
  try {
    for (const h of tree.hidden) {
      // A sparse checkout leaves the file off disk, so there is no edit to hide.
      if (within(h.path, file) && !(h.sparse && !onDisk(repo, h.path))) {
        return { path: declared, unreadable: 'git is set to ignore edits to it' };
      }
    }
    if (atHead === null && onDisk(repo, file)) return { path: declared, unreadable: 'not tracked by git' };
  } catch (e) {
    return { path: declared, unreadable: reasonOf(e) };
  }
  return { path: declared, changed: false };
}

/** The object id of each `<commit>:<path>` name, or null when absent. One process. */
async function objectIds(repo: Repo, names: readonly string[]): Promise<Map<string, string | null>> {
  const ids = new Map<string, string | null>();
  if (names.length === 0) return ids;
  const out = await read(repo, ['cat-file', '--batch-check=%(objectname)'], `${names.join('\n')}\n`);
  const lines = out.split('\n');
  names.forEach((name, i) => {
    const line = lines[i] ?? '';
    if (/^[0-9a-f]{40,64}$/.test(line)) ids.set(name, line);
    else if (line === `${name} missing`) ids.set(name, null);
    else throw new Unreadable('git cat-file gave an answer that could not be read');
  });
  return ids;
}

// ─── Targets ─────────────────────────────────────────────────────────────────

async function compareTarget(
  repo: Repo,
  rootDir: string,
  objects: ObjectReader,
  baseline: string,
  target: FreshnessRequestTarget,
): Promise<FreshnessTarget> {
  if ('unreadable' in target) return target;
  const owned = ownedPath(repo, path.relative(rootDir, target.file));
  if ('unreadable' in owned) return { id: target.id, unreadable: owned.unreadable };
  let now: string;
  try {
    now = specHash(fs.readFileSync(target.file, 'utf-8'));
  } catch {
    return { id: target.id, unreadable: 'its file could not be read' };
  }
  return { id: target.id, atBaseline: await objects.hash(`${baseline}:${owned.path}`), now };
}

// ─── Public API ──────────────────────────────────────────────────────────────

function reasonOf(e: unknown): string {
  return e instanceof Unreadable ? e.message : `the check failed (${e instanceof Error ? e.message : String(e)})`;
}

function unreadable(request: FreshnessRequest, reason: string): Freshness {
  return assessFreshness({ baseline: null, files: [], targets: [], problems: [reason, ...request.problems] });
}

async function check(
  rootDir: string,
  requests: readonly FreshnessRequest[],
  signal: AbortSignal,
): Promise<Map<string, Freshness>> {
  const results = new Map<string, Freshness>();
  const repo = await openRepo(rootDir, signal);
  const history = await readHistory(repo);
  const objects = new ObjectReader(repo);
  try {
    const found: { request: FreshnessRequest; commit: string }[] = [];
    for (const request of requests) {
      try {
        const own = ownedPath(repo, path.relative(rootDir, request.specFile));
        if ('unreadable' in own) throw new Unreadable(`the spec file is ${own.unreadable}`);
        const now = specHash(fs.readFileSync(request.specFile, 'utf-8'));
        found.push({ request, commit: await derivedBaseline(repo, history, objects, own.path, now) });
      } catch (e) {
        if (signal.aborted) throw e;
        results.set(request.id, unreadable(request, reasonOf(e)));
      }
      // Hand the thread back between specs: the walk itself is in memory.
      await new Promise<void>((resolve) => setImmediate(resolve));
    }

    const names = new Set<string>();
    for (const { request, commit } of found) {
      for (const declared of request.files) {
        const owned = ownedPath(repo, declared);
        if ('path' in owned) names.add(`${commit}:${owned.path}`).add(`${repo.head}:${owned.path}`);
      }
    }
    const ids = await objectIds(repo, [...names]);
    const tree = await readWorkingTree(repo);

    for (const { request, commit } of found) {
      const files = request.files.map((declared): FreshnessFile => {
        const owned = ownedPath(repo, declared);
        if ('unreadable' in owned) return { path: declared, unreadable: owned.unreadable };
        const before = ids.get(`${commit}:${owned.path}`) ?? null;
        const head = ids.get(`${repo.head}:${owned.path}`) ?? null;
        return compareFile(repo, tree, declared, owned.path, before, head);
      });
      const targets = await Promise.all(
        request.targets.map((t) => compareTarget(repo, rootDir, objects, commit, t)),
      );
      results.set(
        request.id,
        assessFreshness({ baseline: { commit, derived: true }, files, targets, problems: request.problems }),
      );
    }

    // Status compares with whatever HEAD is now. If HEAD moved since the first read, the two
    // halves of the comparison used different commits and could miss a change between them.
    if ((await headOf(repo)) !== repo.head) {
      throw new Unreadable('the checked-out commit changed during the check');
    }
    return results;
  } finally {
    objects.close();
  }
}

/**
 * Check each request against local git. Never rejects: whatever could not be read is an
 * `unknown` with its reason. Every request gets a result. With no requests, no git runs.
 */
export async function readSpecFreshness(
  rootDir: string,
  requests: readonly FreshnessRequest[],
  timeoutMs: number = TIMEOUT_MS,
): Promise<Map<string, Freshness>> {
  if (requests.length === 0) return new Map();
  const abort = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    abort.abort();
  }, timeoutMs);
  try {
    return await check(rootDir, requests, abort.signal);
  } catch (e) {
    const reason = timedOut ? `the check took longer than ${timeoutMs / 1000} seconds` : reasonOf(e);
    return new Map(requests.map((r) => [r.id, unreadable(r, reason)]));
  } finally {
    clearTimeout(timer);
  }
}
