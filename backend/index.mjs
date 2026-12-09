import { execFile } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
  watch,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const GIT_MAX_BUFFER = 16 * 1024 * 1024;
const REQUEST_BUDGET_MS = 8_500;
const MIN_GIT_BUDGET_MS = 250;
const MAX_DIFF_BYTES = 512 * 1024;
const MAX_DIFF_JSON_BYTES = 1_500_000;
const MAX_BATCH_IPC_BYTES = 1_400_000;
const MAX_BATCH_FILES = 12;
const MAX_UNTRACKED_BYTES = 256 * 1024;
const MAX_RECENT_REPOS = 20;
const MAX_WATCHED_REPOS = 4;
const STATUS_CACHE_MAX_AGE_MS = 30_000;
const MAX_COMMIT_DETAIL_CACHE = 200;
const MAX_COMMIT_DETAIL_BYTES = 4 * 1024 * 1024;
const MAX_COMMIT_DIFF_CACHE = 120;
const MAX_COMMIT_DIFF_BYTES = 6 * 1024 * 1024;
const MAX_LOG_CACHE = 80;
const MAX_LOG_CACHE_BYTES = 4 * 1024 * 1024;
const MAX_REFS_CACHE = 40;
const HASH_RE = /^[0-9a-f]{4,40}$/i;
const FULL_HASH_RE = /^[0-9a-f]{40,64}$/i;
const FIELD_SEP = "\x1f";
const RECORD_SEP = "\x1e";
const LOG_FORMAT = `--format=${RECORD_SEP}%H${FIELD_SEP}%h${FIELD_SEP}%P${FIELD_SEP}%an${FIELD_SEP}%ae${FIELD_SEP}%at${FIELD_SEP}%s${FIELD_SEP}%D`;
const IS_WIN = process.platform === "win32";

export class GitServiceError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function lruGet(map, key) {
  if (!map.has(key)) return undefined;
  const val = map.get(key);
  map.delete(key);
  map.set(key, val);
  return val;
}

function lruSet(map, key, value, maxSize) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    map.delete(oldest);
  }
}

const repoContextCache = new Map();
const packedRefsCache = new Map();
const refsCache = new Map();
const logCache = new Map();
const submoduleCache = new Map();
const statusCache = new Map();
const commitDetailCache = new Map();
const commitDiffCache = new Map();
let commitDetailCacheBytes = 0;
let commitDiffCacheBytes = 0;
let logCacheBytes = 0;
const inFlightOverview = new Map();
const repoWatchers = new Map();

function normalizePathKey(p) {
  const resolved = resolve(p);
  return IS_WIN ? resolved.toLowerCase() : resolved;
}

function safeStat(p) {
  try {
    return statSync(p);
  } catch {
    return null;
  }
}

function statSig(p) {
  const st = safeStat(p);
  return st ? `${st.mtimeMs}:${st.size}` : "-";
}

function createDeadline(budgetMs = REQUEST_BUDGET_MS) {
  return Date.now() + budgetMs;
}

function remainingBudget(deadline, label = "git") {
  const left = deadline - Date.now();
  if (left < MIN_GIT_BUDGET_MS) {
    throw new GitServiceError("GIT_TIMEOUT", `${label} exceeded request time budget.`);
  }
  return left;
}

// Store an owned UTF-8 Buffer so V8 SlicedStrings cannot pin multi-megabyte git stdout buffers.
function setCommitDiffCache(key, value) {
  const diffBuf = Buffer.from(value?.diff || "", "utf8");
  const entry = {
    hash: value.hash,
    file: value.file,
    truncated: Boolean(value.truncated),
    diffBuf,
    bytes: diffBuf.length + 256,
  };
  const existing = commitDiffCache.get(key);
  if (existing) {
    commitDiffCacheBytes -= existing.bytes;
    commitDiffCache.delete(key);
  }
  commitDiffCache.set(key, entry);
  commitDiffCacheBytes += entry.bytes;
  while (commitDiffCache.size > MAX_COMMIT_DIFF_CACHE || commitDiffCacheBytes > MAX_COMMIT_DIFF_BYTES) {
    const oldestKey = commitDiffCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = commitDiffCache.get(oldestKey);
    commitDiffCacheBytes -= oldest.bytes;
    commitDiffCache.delete(oldestKey);
  }
}

function getCommitDiffCache(key) {
  const hit = commitDiffCache.get(key);
  if (!hit) return undefined;
  commitDiffCache.delete(key);
  commitDiffCache.set(key, hit);
  return {
    hash: hit.hash,
    file: hit.file,
    diff: hit.diffBuf.toString("utf8"),
    truncated: hit.truncated,
  };
}

// Serialize log pages into an owned Buffer so V8 SlicedStrings cannot pin full git log stdout.
function setLogCache(key, value) {
  const buf = Buffer.from(JSON.stringify(value), "utf8");
  const existing = logCache.get(key);
  if (existing) {
    logCacheBytes -= existing.bytes;
    logCache.delete(key);
  }
  const bytes = buf.length + 128;
  logCache.set(key, { buf, bytes });
  logCacheBytes += bytes;
  while (logCache.size > MAX_LOG_CACHE || logCacheBytes > MAX_LOG_CACHE_BYTES) {
    const oldestKey = logCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = logCache.get(oldestKey);
    logCacheBytes -= oldest.bytes;
    logCache.delete(oldestKey);
  }
}

function getLogCache(key) {
  const hit = logCache.get(key);
  if (!hit) return undefined;
  logCache.delete(key);
  logCache.set(key, hit);
  return JSON.parse(hit.buf.toString("utf8"));
}

function setCommitDetailCache(key, value) {
  const buf = Buffer.from(JSON.stringify(value), "utf8");
  const bytes = buf.length + 128;
  if (bytes > MAX_COMMIT_DETAIL_BYTES) return;
  const existing = commitDetailCache.get(key);
  if (existing) {
    commitDetailCacheBytes -= existing.bytes;
    commitDetailCache.delete(key);
  }
  commitDetailCache.set(key, { buf, bytes });
  commitDetailCacheBytes += bytes;
  while (commitDetailCache.size > MAX_COMMIT_DETAIL_CACHE || commitDetailCacheBytes > MAX_COMMIT_DETAIL_BYTES) {
    const oldestKey = commitDetailCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = commitDetailCache.get(oldestKey);
    commitDetailCacheBytes -= oldest.bytes;
    commitDetailCache.delete(oldestKey);
  }
}

function getCommitDetailCache(key) {
  const hit = commitDetailCache.get(key);
  if (!hit) return undefined;
  commitDetailCache.delete(key);
  commitDetailCache.set(key, hit);
  return JSON.parse(hit.buf.toString("utf8"));
}

function ensureRepoWatcher(repoRoot) {
  const key = normalizePathKey(repoRoot);
  const existing = repoWatchers.get(key);
  if (existing) {
    repoWatchers.delete(key);
    repoWatchers.set(key, existing);
    return existing;
  }
  const entry = { watcher: null, seq: 0, active: false };
  try {
    const watcher = watch(repoRoot, { recursive: true, persistent: false }, (_event, filename) => {
      if (typeof filename === "string") {
        const norm = filename.replace(/\\/g, "/");
        if (
          norm.startsWith(".git/objects/") ||
          norm.startsWith(".git/logs/") ||
          (norm.startsWith(".git/") && norm.endsWith(".lock"))
        ) {
          return;
        }
      }
      entry.seq += 1;
    });
    watcher.on("error", () => {
      entry.active = false;
      entry.seq += 1;
      statusCache.delete(key);
      try {
        watcher.close();
      } catch {
        // ignore
      }
    });
    if (typeof watcher.unref === "function") watcher.unref();
    entry.watcher = watcher;
    entry.active = true;
  } catch {
    entry.active = false;
  }
  repoWatchers.set(key, entry);
  while (repoWatchers.size > MAX_WATCHED_REPOS) {
    const oldestKey = repoWatchers.keys().next().value;
    const oldest = repoWatchers.get(oldestKey);
    repoWatchers.delete(oldestKey);
    statusCache.delete(oldestKey);
    if (oldest) oldest.active = false;
    try {
      oldest?.watcher?.close();
    } catch {
      // ignore
    }
  }
  return entry;
}

export function disposeBackendCaches() {
  for (const entry of repoWatchers.values()) {
    try {
      entry.watcher?.close();
    } catch {
      // ignore
    }
  }
  repoWatchers.clear();
  statusCache.clear();
}

async function runGit(cwd, args, { allowExitCodes = [0], deadline = createDeadline() } = {}) {
  const timeout = remainingBudget(deadline, `git ${args[0] || ""}`);
  try {
    const { stdout, stderr } = await execFileAsync(
      "git",
      ["--no-optional-locks", "-c", "core.quotepath=false", ...args],
      {
        cwd,
        maxBuffer: GIT_MAX_BUFFER,
        timeout,
        windowsHide: true,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: "0",
          LC_ALL: "C",
        },
      },
    );
    return { stdout, stderr, exitCode: 0 };
  } catch (error) {
    if (error && error.code === "ENOENT") {
      throw new GitServiceError("GIT_NOT_FOUND", "git executable was not found on PATH.");
    }
    if (error && (error.killed || error.signal === "SIGTERM" || error.code === "ETIMEDOUT")) {
      throw new GitServiceError("GIT_TIMEOUT", `git ${args[0] || ""} timed out after ${timeout}ms.`);
    }
    const exitCode = typeof error?.code === "number" ? error.code : 1;
    if (allowExitCodes.includes(exitCode)) {
      return {
        stdout: typeof error.stdout === "string" ? error.stdout : "",
        stderr: typeof error.stderr === "string" ? error.stderr : "",
        exitCode,
      };
    }
    const stderr = typeof error?.stderr === "string" ? error.stderr.trim() : "";
    throw new GitServiceError("GIT_FAILED", stderr || error?.message || "git command failed");
  }
}

function isValidGitMetadata(gitDir, commonDir) {
  const objStat = safeStat(join(commonDir, "objects"));
  if (!objStat || !objStat.isDirectory()) return false;
  try {
    const headRaw = readFileSync(join(gitDir, "HEAD"), "utf8").trim();
    return /^ref:\s+\S+/.test(headRaw) || FULL_HASH_RE.test(headRaw);
  } catch {
    return false;
  }
}

function hasCloserDotGit(startDir, cachedRoot) {
  const targetKey = normalizePathKey(cachedRoot);
  let dir = resolve(startDir);
  while (normalizePathKey(dir) !== targetKey) {
    if (existsSync(join(dir, ".git"))) return true;
    const parent = dirname(dir);
    if (parent === dir) return true;
    dir = parent;
  }
  return false;
}

function locateGitContextSync(startDir) {
  const startKey = normalizePathKey(startDir);
  const cached = lruGet(repoContextCache, startKey);
  if (
    cached &&
    existsSync(join(cached.repoRoot, ".git")) &&
    isValidGitMetadata(cached.gitDir, cached.commonDir) &&
    !hasCloserDotGit(startDir, cached.repoRoot)
  ) {
    return cached;
  }
  if (cached) repoContextCache.delete(startKey);

  let dir = resolve(startDir);
  while (true) {
    const dotGit = join(dir, ".git");
    const st = safeStat(dotGit);
    if (st) {
      let gitDir = null;
      if (st.isDirectory()) {
        if (existsSync(join(dotGit, "HEAD"))) {
          gitDir = dotGit;
        }
      } else if (st.isFile()) {
        try {
          const content = readFileSync(dotGit, "utf8");
          const m = /^gitdir:\s*(.+)$/m.exec(content);
          if (m) {
            const candidate = resolve(dir, m[1].trim());
            if (existsSync(join(candidate, "HEAD"))) {
              gitDir = candidate;
            }
          }
        } catch {
          // ignore unreadable .git file
        }
      }

      if (gitDir) {
        let commonDir = gitDir;
        const commonFile = join(gitDir, "commondir");
        if (existsSync(commonFile)) {
          try {
            const rel = readFileSync(commonFile, "utf8").trim();
            if (rel) commonDir = resolve(gitDir, rel);
          } catch {
            // fallback to gitDir
          }
        }
        if (isValidGitMetadata(gitDir, commonDir)) {
          const ctx = { repoRoot: dir, gitDir, commonDir };
          lruSet(repoContextCache, startKey, ctx, 64);
          lruSet(repoContextCache, normalizePathKey(dir), ctx, 64);
          return ctx;
        }
      }
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

async function resolveGitContext(rawCwd, deadline = createDeadline()) {
  if (typeof rawCwd !== "string" || rawCwd.trim().length === 0) {
    throw new GitServiceError("MISSING_CWD", "Missing required cwd parameter.");
  }
  const cwd = rawCwd.trim();
  if (!isAbsolute(cwd)) {
    throw new GitServiceError("INVALID_CWD", "cwd must be an absolute path.");
  }
  const st = safeStat(cwd);
  if (!st) {
    throw new GitServiceError("CWD_NOT_FOUND", `Directory does not exist: ${cwd}`);
  }
  if (!st.isDirectory()) {
    throw new GitServiceError("CWD_NOT_DIRECTORY", `Path is not a directory: ${cwd}`);
  }
  const fast = locateGitContextSync(cwd);
  if (fast) return fast;

  const res = await runGit(cwd, ["rev-parse", "--show-toplevel"], { allowExitCodes: [0, 128], deadline });
  if (res.exitCode !== 0 || !res.stdout.trim()) {
    throw new GitServiceError("NOT_A_GIT_REPO", "Current workspace is not inside a Git repository.");
  }
  const repoRoot = resolve(res.stdout.trim());
  const ctx = locateGitContextSync(repoRoot) || {
    repoRoot,
    gitDir: join(repoRoot, ".git"),
    commonDir: join(repoRoot, ".git"),
  };
  return ctx;
}

export async function resolveRepoRoot(rawCwd) {
  return (await resolveGitContext(rawCwd)).repoRoot;
}

function isReftableRepo(commonDir) {
  return existsSync(join(commonDir, "reftable", "tables.list"));
}

function readPackedRefs(commonDir) {
  const file = join(commonDir, "packed-refs");
  const sig = statSig(file);
  const key = normalizePathKey(file);
  const cached = packedRefsCache.get(key);
  if (cached && cached.sig === sig) return cached.map;

  const map = new Map();
  if (sig !== "-") {
    try {
      const text = readFileSync(file, "utf8");
      for (const line of text.split(/\r?\n/)) {
        if (!line || line[0] === "#" || line[0] === "^") continue;
        const sp = line.indexOf(" ");
        if (sp <= 0) continue;
        const hash = line.slice(0, sp);
        const ref = line.slice(sp + 1).trim();
        if (ref) map.set(ref, hash);
      }
    } catch {
      // ignore
    }
  }
  lruSet(packedRefsCache, key, { sig, map }, 32);
  return map;
}

function resolveRefHashSync(gitDir, commonDir, refName, depth = 0) {
  if (!refName || depth > 5) return "";
  for (const base of [gitDir, commonDir]) {
    const refFile = join(base, refName);
    if (existsSync(refFile)) {
      try {
        const raw = readFileSync(refFile, "utf8").trim();
        if (raw.startsWith("ref:")) {
          return resolveRefHashSync(gitDir, commonDir, raw.slice(4).trim(), depth + 1);
        }
        if (FULL_HASH_RE.test(raw)) return raw;
      } catch {
        // ignore
      }
    }
  }
  const packed = readPackedRefs(commonDir);
  return packed.get(refName) || "";
}

function readHeadInfoSync(gitDir, commonDir) {
  try {
    const raw = readFileSync(join(gitDir, "HEAD"), "utf8").trim();
    if (raw.startsWith("ref:")) {
      const ref = raw.slice(4).trim();
      const branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : "";
      const hash = resolveRefHashSync(gitDir, commonDir, ref);
      return { ref, branch, hash };
    }
    if (FULL_HASH_RE.test(raw)) {
      return { ref: "", branch: "", hash: raw };
    }
  } catch {
    // ignore
  }
  return { ref: "", branch: "", hash: "" };
}

function collectRefsTreeSig(dir, depth, parts, budget) {
  if (depth < 0 || budget.count <= 0) return false;
  const st = safeStat(dir);
  if (!st || !st.isDirectory()) return true;
  parts.push(`${st.mtimeMs}`);
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return false;
  }
  budget.count -= entries.length;
  if (budget.count < 0) return false;
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!collectRefsTreeSig(full, depth - 1, parts, budget)) return false;
    } else {
      const fst = safeStat(full);
      if (fst) parts.push(`${entry.name}:${fst.mtimeMs}:${fst.size}`);
    }
  }
  return true;
}

function collectWorktreeHeadSigs(commonDir, parts) {
  const wtRoot = join(commonDir, "worktrees");
  const st = safeStat(wtRoot);
  if (!st || !st.isDirectory()) return;
  parts.push(`wt:${st.mtimeMs}`);
  try {
    for (const entry of readdirSync(wtRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      parts.push(`w:${entry.name}:${statSig(join(wtRoot, entry.name, "HEAD"))}`);
    }
  } catch {
    // ignore
  }
}

function getRepoRefsFingerprint(gitDir, commonDir) {
  const parts = [
    statSig(join(gitDir, "HEAD")),
    statSig(join(commonDir, "HEAD")),
    statSig(join(commonDir, "logs", "refs", "stash")),
  ];
  collectWorktreeHeadSigs(commonDir, parts);

  if (isReftableRepo(commonDir)) {
    parts.push(`rt:${statSig(join(commonDir, "reftable", "tables.list"))}`);
    return parts.join("|");
  }

  parts.push(statSig(join(commonDir, "packed-refs")));
  const budget = { count: 4000 };
  const ok = collectRefsTreeSig(join(commonDir, "refs"), 6, parts, budget);
  return ok ? parts.join("|") : null;
}

function readWorktreesFast(repoRoot, gitDir, commonDir) {
  if (basename(commonDir) !== ".git" || isReftableRepo(commonDir)) return null;
  const mainRoot = dirname(commonDir);
  const currentKey = normalizePathKey(repoRoot);
  const result = [];

  const mainHead = readHeadInfoSync(commonDir, commonDir);
  result.push({
    path: mainRoot,
    name: basename(mainRoot),
    branch: mainHead.branch,
    current: normalizePathKey(mainRoot) === currentKey,
  });

  const wtRoot = join(commonDir, "worktrees");
  const st = safeStat(wtRoot);
  if (st && st.isDirectory()) {
    try {
      for (const entry of readdirSync(wtRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const entryDir = join(wtRoot, entry.name);
        const gitdirFile = join(entryDir, "gitdir");
        if (!existsSync(gitdirFile)) continue;
        const targetGit = readFileSync(gitdirFile, "utf8").trim();
        if (!targetGit) continue;
        const wtPath = resolve(dirname(resolve(entryDir, targetGit)));
        const head = readHeadInfoSync(entryDir, commonDir);
        result.push({
          path: wtPath,
          name: basename(wtPath),
          branch: head.branch,
          current: normalizePathKey(wtPath) === currentKey,
        });
      }
    } catch {
      return null;
    }
  }
  return result;
}

function readStashesFast(commonDir) {
  if (isReftableRepo(commonDir)) return null;
  const stashLog = join(commonDir, "logs", "refs", "stash");
  if (!existsSync(stashLog)) return [];
  try {
    const raw = readFileSync(stashLog, "utf8");
    const lines = raw.split(/\r?\n/).filter(Boolean);
    const stashes = [];
    for (let i = lines.length - 1, idx = 0; i >= 0 && idx < 50; i -= 1, idx += 1) {
      const line = lines[i];
      const tab = line.indexOf("\t");
      const meta = tab >= 0 ? line.slice(0, tab) : line;
      const message = tab >= 0 ? line.slice(tab + 1) : "";
      const hash = meta.split(" ")[1] || "";
      if (!hash) continue;
      stashes.push({
        hash,
        ref: `stash@{${idx}}`,
        message,
      });
    }
    return stashes;
  } catch {
    return null;
  }
}

function parseGitConfigValue(raw) {
  let out = "";
  let inQuotes = false;
  let pendingSpace = "";
  let seenNonSpace = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === "\\" && i + 1 < raw.length) {
      if (seenNonSpace && pendingSpace) {
        out += pendingSpace;
        pendingSpace = "";
      }
      const next = raw[i + 1];
      if (next === "n") out += "\n";
      else if (next === "t") out += "\t";
      else if (next === "b") out += "\b";
      else out += next;
      seenNonSpace = true;
      i += 1;
      continue;
    }
    if (ch === '"') {
      if (seenNonSpace && pendingSpace) {
        out += pendingSpace;
        pendingSpace = "";
      }
      inQuotes = !inQuotes;
      seenNonSpace = true;
      continue;
    }
    if (!inQuotes && (ch === "#" || ch === ";")) {
      break;
    }
    if (!inQuotes && (ch === " " || ch === "\t")) {
      if (seenNonSpace) pendingSpace += ch;
      continue;
    }
    if (pendingSpace) {
      out += pendingSpace;
      pendingSpace = "";
    }
    out += ch;
    seenNonSpace = true;
  }
  return out;
}

function parseGitmodulesFile(content) {
  const list = [];
  let currentName = null;
  let currentPath = null;
  const flush = () => {
    if (currentPath) {
      list.push({ name: currentName || currentPath, path: currentPath });
    }
    currentName = null;
    currentPath = null;
  };
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line[0] === "#" || line[0] === ";") continue;
    const sec = /^\[submodule\s+"((?:[^"\\]|\\.)+)"\]\s*(?:[#;].*)?$/i.exec(line);
    if (sec) {
      flush();
      currentName = sec[1].replace(/\\(["\\])/g, "$1");
      continue;
    }
    if (line[0] === "[") {
      flush();
      continue;
    }
    if (currentName !== null) {
      const m = /^path\s*=\s*(.+)$/i.exec(line);
      if (m) {
        currentPath = parseGitConfigValue(m[1]);
      }
    }
  }
  flush();
  return list;
}

function readInactiveSubmodules(gitDir, commonDir) {
  const inactive = new Set();
  const files = [join(commonDir, "config")];
  const worktreeConfig = join(gitDir, "config.worktree");
  if (existsSync(worktreeConfig)) files.push(worktreeConfig);
  for (const configFile of files) {
    if (!existsSync(configFile)) continue;
    try {
      const content = readFileSync(configFile, "utf8");
      if (!/active/i.test(content)) continue;
      let currentName = null;
      for (const rawLine of content.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line[0] === "#" || line[0] === ";") continue;
        const sec = /^\[submodule\s+"((?:[^"\\]|\\.)+)"\]\s*(?:[#;].*)?$/i.exec(line);
        if (sec) {
          currentName = sec[1].replace(/\\(["\\])/g, "$1");
          continue;
        }
        if (line[0] === "[") {
          currentName = null;
          continue;
        }
        if (currentName !== null) {
          const m = /^active\s*=\s*(.+)$/i.exec(line);
          if (m) {
            const val = parseGitConfigValue(m[1]).toLowerCase();
            if (val === "false" || val === "no" || val === "off" || val === "0") {
              inactive.add(currentName);
            } else if (val === "true" || val === "yes" || val === "on" || val === "1") {
              inactive.delete(currentName);
            }
          }
        }
      }
    } catch {
      // ignore
    }
  }
  return inactive;
}

async function readSubmodulesFast(repoRoot, gitDir, commonDir, { force = false, deadline = createDeadline() } = {}) {
  const gitmodulesPath = join(repoRoot, ".gitmodules");
  const gmSig = statSig(gitmodulesPath);
  if (gmSig === "-") return [];

  let configured;
  try {
    configured = parseGitmodulesFile(readFileSync(gitmodulesPath, "utf8"));
  } catch {
    return [];
  }
  if (configured.length === 0) return [];

  const indexSig = statSig(join(gitDir, "index"));
  const configSig = `${statSig(join(commonDir, "config"))}:${statSig(join(gitDir, "config.worktree"))}`;
  const inactiveSet = readInactiveSubmodules(gitDir, commonDir);
  const subHeads = await Promise.all(
    configured.map(async (item) => {
      const fullPath = resolve(repoRoot, item.path);
      if (inactiveSet.has(item.name)) {
        return { item, fullPath, subHead: "", headSig: "inactive" };
      }
      const subCtx = locateGitContextSync(fullPath);
      if (!subCtx || normalizePathKey(subCtx.repoRoot) !== normalizePathKey(fullPath)) {
        return { item, fullPath, subHead: "", headSig: "-" };
      }
      if (isReftableRepo(subCtx.commonDir)) {
        const res = await runGit(fullPath, ["rev-parse", "HEAD"], { allowExitCodes: [0, 128], deadline });
        const subHead = res.exitCode === 0 ? res.stdout.trim() : "";
        return {
          item,
          fullPath,
          subHead,
          headSig: `${subHead}:${statSig(join(subCtx.commonDir, "reftable", "tables.list"))}`,
        };
      }
      const head = readHeadInfoSync(subCtx.gitDir, subCtx.commonDir);
      return {
        item,
        fullPath,
        subHead: head.hash,
        headSig: `${head.hash}:${statSig(join(subCtx.gitDir, "HEAD"))}`,
      };
    }),
  );

  const cacheKey = `${normalizePathKey(repoRoot)}|${gmSig}|${indexSig}|${configSig}|${subHeads.map((s) => s.headSig).join(",")}`;
  if (!force) {
    const cached = lruGet(submoduleCache, cacheKey);
    if (cached) return cached;
  }

  const paths = configured.map((c) => c.path);
  const res = await runGit(repoRoot, ["ls-files", "-s", "-z", "--", ...paths], {
    allowExitCodes: [0, 128],
    deadline,
  });
  const stageMap = new Map();
  for (const token of res.stdout.split("\0")) {
    if (!token) continue;
    const tab = token.indexOf("\t");
    if (tab < 0) continue;
    const [mode, hash, stage] = token.slice(0, tab).split(" ");
    const subPath = token.slice(tab + 1);
    if (mode !== "160000") continue;
    const prev = stageMap.get(subPath) || { hash: "", conflict: false };
    if (stage !== "0") prev.conflict = true;
    if (!prev.hash || stage === "0") prev.hash = hash;
    stageMap.set(subPath, prev);
  }

  const submodules = [];
  for (const { item, fullPath, subHead } of subHeads) {
    const entry = stageMap.get(item.path);
    if (!entry) continue;
    let state;
    let hash;
    if (entry.conflict) {
      state = "conflict";
      hash = subHead || entry.hash;
    } else if (!subHead) {
      state = "uninitialized";
      hash = entry.hash;
    } else if (subHead !== entry.hash) {
      state = "modified";
      hash = subHead;
    } else {
      state = "clean";
      hash = subHead;
    }
    submodules.push({
      name: item.name,
      path: item.path,
      fullPath,
      hash,
      state,
    });
  }

  lruSet(submoduleCache, cacheKey, submodules, 32);
  return submodules;
}

export function parseDecorations(raw) {
  if (!raw || !raw.trim()) return [];
  const refs = [];
  for (const part of raw.split(",").map((s) => s.trim()).filter(Boolean)) {
    if (part.startsWith("HEAD -> ")) {
      refs.push({ type: "head", name: part.slice("HEAD -> ".length).trim(), isHead: true });
    } else if (part === "HEAD") {
      refs.push({ type: "detached", name: "HEAD", isHead: true });
    } else if (part.startsWith("tag: ")) {
      refs.push({ type: "tag", name: part.slice("tag: ".length).trim(), isHead: false });
    } else if (part.includes("/")) {
      refs.push({ type: "remote", name: part, isHead: false });
    } else {
      refs.push({ type: "local", name: part, isHead: false });
    }
  }
  return refs;
}

export function parsePorcelainStatusZ(output) {
  const staged = [];
  const unstaged = [];
  const untracked = [];
  if (!output) return { staged, unstaged, untracked };

  const tokens = output.split("\0");
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token || token.length < 4) continue;
    const x = token[0];
    const y = token[1];
    const path = token.slice(3);
    let oldPath;
    if (x === "R" || x === "C" || y === "R" || y === "C") {
      oldPath = tokens[i + 1];
      i += 1;
    }

    if (x === "?" && y === "?") {
      untracked.push({ path, status: "?", section: "untracked" });
      continue;
    }
    if (x === "!" && y === "!") continue;
    if (x !== " " && x !== "?") {
      staged.push({ path, ...(oldPath ? { oldPath } : {}), status: x, section: "staged" });
    }
    if (y !== " " && y !== "?") {
      unstaged.push({ path, ...(oldPath ? { oldPath } : {}), status: y, section: "unstaged" });
    }
  }

  return { staged, unstaged, untracked };
}

function afterNthSpace(str, n) {
  let pos = -1;
  for (let i = 0; i < n; i += 1) {
    pos = str.indexOf(" ", pos + 1);
    if (pos === -1) return "";
  }
  return str.slice(pos + 1);
}

export function parsePorcelainStatusV2Z(output) {
  let currentBranch = "";
  let headOid = "";
  let upstream = null;
  let ahead = 0;
  let behind = 0;
  const staged = [];
  const unstaged = [];
  const untracked = [];

  if (!output) {
    return { currentBranch, headOid, upstream, ahead, behind, changes: { staged, unstaged, untracked } };
  }

  const tokens = output.split("\0");
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token) continue;
    const prefix = token[0];
    if (prefix === "#") {
      if (token.startsWith("# branch.oid ")) {
        headOid = token.slice("# branch.oid ".length).trim();
      } else if (token.startsWith("# branch.head ")) {
        currentBranch = token.slice("# branch.head ".length).trim();
      } else if (token.startsWith("# branch.upstream ")) {
        upstream = token.slice("# branch.upstream ".length).trim();
      } else if (token.startsWith("# branch.ab ")) {
        const m = /\+(\d+)\s+-(\d+)/.exec(token);
        if (m) {
          ahead = Number.parseInt(m[1], 10) || 0;
          behind = Number.parseInt(m[2], 10) || 0;
        }
      }
      continue;
    }

    if (prefix === "1" && token[1] === " ") {
      const x = token[2];
      const y = token[3];
      const path = afterNthSpace(token, 8);
      if (!path) continue;
      if (x !== "." && x !== " ") staged.push({ path, status: x, section: "staged" });
      if (y !== "." && y !== " ") unstaged.push({ path, status: y, section: "unstaged" });
    } else if (prefix === "2" && token[1] === " ") {
      const x = token[2];
      const y = token[3];
      const path = afterNthSpace(token, 9);
      const oldPath = tokens[i + 1] || undefined;
      i += 1;
      if (!path) continue;
      if (x !== "." && x !== " ") {
        staged.push({ path, ...(oldPath ? { oldPath } : {}), status: x, section: "staged" });
      }
      if (y !== "." && y !== " ") {
        unstaged.push({ path, ...(oldPath ? { oldPath } : {}), status: y, section: "unstaged" });
      }
    } else if (prefix === "u" && token[1] === " ") {
      const x = token[2];
      const y = token[3];
      const path = afterNthSpace(token, 10);
      if (!path) continue;
      if (x !== "." && x !== " ") staged.push({ path, status: x, section: "staged" });
      if (y !== "." && y !== " ") unstaged.push({ path, status: y, section: "unstaged" });
    } else if (prefix === "?" && token[1] === " ") {
      const path = token.slice(2);
      if (path) untracked.push({ path, status: "?", section: "untracked" });
    }
  }

  return { currentBranch, headOid, upstream, ahead, behind, changes: { staged, unstaged, untracked } };
}

function validateRepoFilePath(repoRoot, filePath) {
  if (typeof filePath !== "string" || !filePath.trim() || filePath.includes("\0")) {
    throw new GitServiceError("INVALID_FILE", "Invalid file path.");
  }
  const normalized = filePath.replace(/\\/g, "/");
  if (normalized.startsWith("/") || normalized.startsWith("-")) {
    throw new GitServiceError("INVALID_FILE", "File path must be repository-relative.");
  }
  const abs = resolve(repoRoot, normalized);
  const rel = relative(repoRoot, abs);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new GitServiceError("INVALID_FILE", "File path escapes repository root.");
  }
  return { normalized, abs };
}

function truncateDiff(text) {
  let out = text;
  let truncated = false;
  if (Buffer.byteLength(out, "utf8") > MAX_DIFF_BYTES) {
    out = Buffer.from(out, "utf8").subarray(0, MAX_DIFF_BYTES).toString("utf8");
    truncated = true;
  }
  if (Buffer.byteLength(JSON.stringify(out), "utf8") > MAX_DIFF_JSON_BYTES) {
    let lo = 0;
    let hi = out.length;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (Buffer.byteLength(JSON.stringify(out.slice(0, mid)), "utf8") <= MAX_DIFF_JSON_BYTES) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    out = out.slice(0, lo);
    truncated = true;
  }
  return { diff: out, truncated };
}

function diffPaths(repoRoot, file, oldPath, normalized) {
  return oldPath && oldPath !== file
    ? [validateRepoFilePath(repoRoot, oldPath).normalized, normalized]
    : [normalized];
}

function parseLogCommits(output) {
  const commits = [];
  for (const record of output.split(RECORD_SEP)) {
    const fields = record.trim().split(FIELD_SEP);
    if (fields.length < 7) continue;
    const [hash, shortHash, parentsRaw, authorName, authorEmail, authorTs, subject, decorRaw] = fields;
    commits.push({
      hash,
      shortHash,
      parents: parentsRaw ? parentsRaw.trim().split(/\s+/) : [],
      authorName,
      authorEmail,
      authorTimestamp: Number.parseInt(authorTs, 10) || 0,
      subject,
      refs: parseDecorations(decorRaw),
    });
  }
  return commits;
}

function parseWorktrees(output, repoRoot) {
  const currentKey = normalizePathKey(repoRoot);
  return output.split("\0\0").filter(Boolean).map((record) => {
    const [location, ...fields] = record.split("\0");
    const path = resolve(location.slice("worktree ".length));
    const branch = fields.find((field) => field.startsWith("branch refs/heads/"));
    return {
      path,
      name: basename(path),
      branch: branch ? branch.slice("branch refs/heads/".length) : "",
      current: normalizePathKey(path) === currentKey,
    };
  });
}

function refList(values) {
  return Array.isArray(values)
    ? values.filter((ref) => typeof ref === "string").map((ref) => ref.trim()).filter((ref) => ref && !/^[-^]/.test(ref))
    : [];
}

async function loadRefsAndTags(repoRoot, refsFingerprint, { force = false, deadline = createDeadline() } = {}) {
  const cacheKey = refsFingerprint ? `${normalizePathKey(repoRoot)}|${refsFingerprint}` : null;
  if (!force && cacheKey) {
    const cached = lruGet(refsCache, cacheKey);
    if (cached) return cached;
  }

  const res = await runGit(
    repoRoot,
    [
      "for-each-ref",
      "--sort=-committerdate",
      `--format=%(refname:short)${FIELD_SEP}%(refname)${FIELD_SEP}%(HEAD)${FIELD_SEP}%(symref)${FIELD_SEP}%(creatordate:unix)`,
      "refs/heads",
      "refs/remotes",
      "refs/tags",
    ],
    { allowExitCodes: [0, 128], deadline },
  );

  const branches = [];
  const branchAliases = new Map();
  const tagEntries = [];

  for (const line of res.stdout.split("\n")) {
    if (!line.trim()) continue;
    const [shortName, fullRef, headFlag, target, creatorTs] = line.split(FIELD_SEP);
    if (!fullRef) continue;
    if (fullRef.startsWith("refs/tags/")) {
      const name = fullRef.slice("refs/tags/".length);
      if (name) tagEntries.push({ name, ts: Number.parseInt(creatorTs, 10) || 0 });
      continue;
    }
    if (target) branchAliases.set(fullRef, target);
    if (!shortName || (target && fullRef.startsWith("refs/remotes/") && shortName.endsWith("/HEAD"))) continue;
    branches.push({
      name: shortName,
      ref: fullRef,
      remote: fullRef.startsWith("refs/remotes/"),
      current: headFlag === "*",
    });
  }

  tagEntries.sort((a, b) => b.ts - a.ts);
  const tags = tagEntries.slice(0, 100).map((t) => t.name);
  const result = { branches, branchAliases, tags };
  if (cacheKey) lruSet(refsCache, cacheKey, result, MAX_REFS_CACHE);
  return result;
}

async function loadStatus(repoRoot, gitDir, refsFingerprint, { force = false, deadline = createDeadline() } = {}) {
  const repoKey = normalizePathKey(repoRoot);
  const indexSig = `${statSig(join(gitDir, "HEAD"))}|${statSig(join(gitDir, "index"))}|${refsFingerprint || ""}`;
  const watcher = ensureRepoWatcher(repoRoot);
  const cached = statusCache.get(repoKey);

  if (
    !force &&
    watcher.active &&
    refsFingerprint !== null &&
    cached &&
    cached.seq === watcher.seq &&
    cached.indexSig === indexSig &&
    Date.now() - cached.at < STATUS_CACHE_MAX_AGE_MS
  ) {
    return cached.value;
  }

  const startSeq = watcher.seq;
  const res = await runGit(
    repoRoot,
    ["status", "--porcelain=v2", "--branch", "-uall", "-z"],
    { allowExitCodes: [0, 128], deadline },
  );
  const parsed = parsePorcelainStatusV2Z(res.stdout);
  const afterIndexSig = `${statSig(join(gitDir, "HEAD"))}|${statSig(join(gitDir, "index"))}|${refsFingerprint || ""}`;
  if (
    repoWatchers.get(repoKey) === watcher &&
    watcher.active &&
    watcher.seq === startSeq &&
    afterIndexSig === indexSig &&
    refsFingerprint !== null
  ) {
    statusCache.set(repoKey, { seq: startSeq, indexSig: afterIndexSig, at: Date.now(), value: parsed });
  }
  return parsed;
}

async function getGitOverviewUncached({
  cwd,
  branch = "all",
  branches: requestedBranches,
  hiddenBranches,
  search = "",
  limit = 120,
  skip = 0,
  force = false,
  deadline = createDeadline(),
}) {
  const { repoRoot, gitDir, commonDir } = await resolveGitContext(cwd, deadline);
  const safeLimit = Math.max(10, Math.min(500, Number.parseInt(String(limit), 10) || 120));
  const safeSkip = Math.max(0, Number.parseInt(String(skip), 10) || 0);
  const refsFingerprint = getRepoRefsFingerprint(gitDir, commonDir);

  const fastWorktrees = readWorktreesFast(repoRoot, gitDir, commonDir);
  const fastStashes = readStashesFast(commonDir);

  const [statusData, refsData, submodules, worktrees, stashes] = await Promise.all([
    loadStatus(repoRoot, gitDir, refsFingerprint, { force: Boolean(force), deadline }),
    loadRefsAndTags(repoRoot, refsFingerprint, { force: Boolean(force), deadline }),
    readSubmodulesFast(repoRoot, gitDir, commonDir, { force: Boolean(force), deadline }),
    fastWorktrees !== null
      ? Promise.resolve(fastWorktrees)
      : runGit(repoRoot, ["worktree", "list", "--porcelain", "-z"], { deadline })
          .then(({ stdout }) => parseWorktrees(stdout, repoRoot))
          .catch(() => []),
    fastStashes !== null
      ? Promise.resolve(fastStashes)
      : runGit(repoRoot, ["stash", "list", "--max-count=50", `--format=%H${FIELD_SEP}%gd${FIELD_SEP}%gs`], { deadline })
          .then(({ stdout }) =>
            stdout
              .split(/\r?\n/)
              .filter(Boolean)
              .map((line) => {
                const [hash, ref, ...message] = line.split(FIELD_SEP);
                return { hash, ref, message: message.join(FIELD_SEP) };
              }),
          )
          .catch(() => []),
  ]);

  const { currentBranch, headOid, upstream, ahead, behind, changes } = statusData;
  const { branches, branchAliases, tags } = refsData;

  const cleanBranch = typeof branch === "string" ? branch.trim() : "all";
  let revision = "--all";
  if (cleanBranch === "head" || cleanBranch === "HEAD") {
    revision = "HEAD";
  } else if (cleanBranch && cleanBranch !== "all" && !cleanBranch.startsWith("-")) {
    revision = cleanBranch;
  }
  const selectedRefs = refList(requestedBranches);
  const hiddenNames = new Set(refList(hiddenBranches));
  const excluded = new Set(
    branches
      .filter(
        ({ name, ref }) =>
          hiddenNames.has(ref) ||
          hiddenNames.has(name) ||
          hiddenNames.has(ref.replace(/^refs\/(heads|remotes)\//, "")),
      )
      .map(({ ref }) => ref),
  );
  if (branches.some(({ ref, current }) => current && excluded.has(ref))) excluded.add("HEAD");
  for (const [alias, target] of branchAliases) {
    if (excluded.has(target)) excluded.add(alias);
  }
  const revisions = selectedRefs.length
    ? ["--end-of-options", ...selectedRefs]
    : revision === "--all"
      ? [...[...excluded].map((ref) => `--exclude=${ref}`), "--all"]
      : [revision];

  const cleanSearch = typeof search === "string" ? search.trim() : "";
  const logCacheKey = refsFingerprint
    ? `${normalizePathKey(repoRoot)}|${refsFingerprint}|${revisions.join("\x1f")}|${cleanSearch}|${safeLimit}|${safeSkip}|${headOid}`
    : null;

  let pageCommits;
  let hasMore;
  const cachedLog = !force && logCacheKey ? getLogCache(logCacheKey) : undefined;

  if (cachedLog) {
    pageCommits = cachedLog.pageCommits;
    hasMore = cachedLog.hasMore;
  } else {
    let commits = [];
    // An unborn HEAD has no history, while --all can still include other refs.
    if (selectedRefs.length || revision !== "HEAD" || headOid !== "(initial)") {
      if (cleanSearch) {
        const logArgs = [
          "log",
          "-F",
          "--regexp-ignore-case",
          "--author-date-order",
          `--max-count=${safeSkip + safeLimit + 1}`,
          LOG_FORMAT,
        ];
        const searches = [
          runGit(repoRoot, [...logArgs, `--grep=${cleanSearch}`, ...revisions, "--"], { deadline }),
          runGit(repoRoot, [...logArgs, `--author=${cleanSearch}`, ...revisions, "--"], { deadline }),
        ];
        const matches = await Promise.all(searches).catch(async (error) => {
          await Promise.allSettled(searches);
          throw error;
        });
        const byHash = new Map();
        for (const { stdout } of matches) {
          for (const item of parseLogCommits(stdout)) byHash.set(item.hash, item);
        }
        commits = [...byHash.values()]
          .sort((a, b) => b.authorTimestamp - a.authorTimestamp)
          .slice(safeSkip, safeSkip + safeLimit + 1);
      } else {
        const { stdout } = await runGit(
          repoRoot,
          [
            "log",
            "--topo-order",
            `--max-count=${safeLimit + 1}`,
            `--skip=${safeSkip}`,
            LOG_FORMAT,
            ...revisions,
            "--",
          ],
          { deadline },
        );
        commits = parseLogCommits(stdout);
      }
    }

    if (cleanSearch && commits.length === 0 && HASH_RE.test(cleanSearch) && safeSkip === 0) {
      const directRes = await runGit(repoRoot, ["show", "-s", LOG_FORMAT, cleanSearch], {
        allowExitCodes: [0, 128],
        deadline,
      });
      if (directRes.exitCode === 0) {
        commits = parseLogCommits(directRes.stdout);
        if (commits.length && !selectedRefs.length && revision === "--all" && excluded.size) {
          const hash = commits[0].hash;
          const { stdout } = await runGit(repoRoot, ["for-each-ref", `--contains=${hash}`, "--format=%(refname)"], {
            deadline,
          });
          const visible = stdout.trim().split(/\r?\n/).some((ref) => ref && !excluded.has(ref));
          const detachedHead =
            !visible && currentBranch === "(detached)"
              ? await runGit(repoRoot, ["merge-base", "--is-ancestor", hash, "HEAD"], {
                  allowExitCodes: [0, 1],
                  deadline,
                })
              : null;
          if (!visible && detachedHead?.exitCode !== 0) commits = [];
        }
      }
    }

    hasMore = commits.length > safeLimit;
    pageCommits = hasMore ? commits.slice(0, safeLimit) : commits;
    if (logCacheKey) {
      setLogCache(logCacheKey, { pageCommits, hasMore });
    }
  }

  return {
    repoRoot,
    repoName: basename(repoRoot),
    branch: currentBranch || (headOid ? headOid.slice(0, 7) : "HEAD"),
    headOid,
    upstream,
    ahead,
    behind,
    branches,
    tags,
    worktrees,
    submodules,
    stashes,
    changes,
    commits: pageCommits,
    hasMore,
  };
}

export async function getGitOverview(params) {
  const effectiveDeadline = typeof params?.deadline === "number" ? params.deadline : createDeadline();
  const dedupeKey = JSON.stringify({
    cwd: typeof params?.cwd === "string" ? normalizePathKey(params.cwd.trim()) : "",
    branch: params?.branch || "all",
    branches: params?.branches || null,
    hiddenBranches: params?.hiddenBranches || null,
    search: params?.search || "",
    limit: params?.limit ?? 120,
    skip: params?.skip ?? 0,
    force: Boolean(params?.force),
  });
  const pending = inFlightOverview.get(dedupeKey);
  if (pending && pending.deadline <= effectiveDeadline) return pending.promise;

  const entry = { deadline: effectiveDeadline, promise: null };
  const task = getGitOverviewUncached({ ...params, deadline: effectiveDeadline }).finally(() => {
    if (inFlightOverview.get(dedupeKey) === entry) {
      inFlightOverview.delete(dedupeKey);
    }
  });
  entry.promise = task;
  if (!pending || effectiveDeadline < pending.deadline) {
    inFlightOverview.set(dedupeKey, entry);
  }
  return task;
}

function parseCombinedCommitOutput(output) {
  const marker = `${RECORD_SEP}\0`;
  const markerIdx = output.indexOf(marker);
  const sepIdx = markerIdx >= 0 ? markerIdx : output.lastIndexOf(RECORD_SEP);
  const metaPart = sepIdx >= 0 ? output.slice(0, sepIdx) : output;
  let diffPart = sepIdx >= 0 ? output.slice(sepIdx + (markerIdx >= 0 ? marker.length : 1)) : "";
  if (diffPart.startsWith("\n")) diffPart = diffPart.slice(1);

  const [
    fullHash,
    shortHash,
    parentsRaw,
    authorName,
    authorEmail,
    authorTs,
    committerName,
    committerEmail,
    committerTs,
    decorRaw,
    subject,
    ...bodyRest
  ] = metaPart.split(FIELD_SEP);

  const parents = parentsRaw ? parentsRaw.trim().split(/\s+/) : [];
  const rawFiles = [];
  const statByPath = new Map();

  if (diffPart) {
    const tokens = diffPart.split("\0");
    let i = 0;
    while (i < tokens.length) {
      const tok = tokens[i];
      if (!tok) {
        i += 1;
        continue;
      }
      if (tok[0] === ":") {
        const spaceIdx = tok.lastIndexOf(" ");
        const rawStatus = spaceIdx >= 0 ? tok.slice(spaceIdx + 1) : "";
        const code = rawStatus[0];
        if ((code === "R" || code === "C") && i + 2 < tokens.length) {
          rawFiles.push({ status: code, oldPath: tokens[i + 1], path: tokens[i + 2] });
          i += 3;
        } else if (i + 1 < tokens.length) {
          rawFiles.push({ status: code, path: tokens[i + 1] });
          i += 2;
        } else {
          i += 1;
        }
        continue;
      }

      const tabParts = tok.split("\t");
      if (tabParts.length >= 3) {
        const additions = tabParts[0] === "-" ? null : Number.parseInt(tabParts[0], 10) || 0;
        const deletions = tabParts[1] === "-" ? null : Number.parseInt(tabParts[1], 10) || 0;
        let filePath = tabParts[2];
        if (!filePath && i + 2 < tokens.length) {
          filePath = tokens[i + 2];
          i += 3;
        } else {
          i += 1;
        }
        if (filePath) {
          statByPath.set(filePath, {
            additions,
            deletions,
            binary: additions === null || deletions === null,
          });
        }
        continue;
      }
      i += 1;
    }
  }

  const seenPaths = new Set();
  const files = [];
  for (const item of rawFiles) {
    if (!item.path || seenPaths.has(item.path)) continue;
    seenPaths.add(item.path);
    const st = statByPath.get(item.path) || { additions: 0, deletions: 0, binary: false };
    files.push({
      status: item.status,
      path: item.path,
      ...(item.oldPath ? { oldPath: item.oldPath } : {}),
      additions: st.additions,
      deletions: st.deletions,
      binary: st.binary,
    });
  }

  return {
    hash: fullHash,
    shortHash,
    parents,
    authorName,
    authorEmail,
    authorTimestamp: Number.parseInt(authorTs, 10) || 0,
    committerName,
    committerEmail,
    committerTimestamp: Number.parseInt(committerTs, 10) || 0,
    refs: parseDecorations(decorRaw || ""),
    subject: subject || "",
    body: bodyRest.join(FIELD_SEP).trim(),
    files,
  };
}

export async function getCommitDetails({ cwd, hash }) {
  const deadline = createDeadline();
  const { repoRoot } = await resolveGitContext(cwd, deadline);
  if (typeof hash !== "string" || !HASH_RE.test(hash.trim())) {
    throw new GitServiceError("INVALID_HASH", "Invalid commit hash.");
  }
  const safeHash = hash.trim();
  const cacheKey = `${normalizePathKey(repoRoot)}|${safeHash}`;
  const cached = getCommitDetailCache(cacheKey);
  if (cached) return cached;

  const res = await runGit(
    repoRoot,
    [
      "show",
      "--diff-merges=first-parent",
      "--root",
      "-M",
      "--raw",
      "--numstat",
      "-z",
      `--format=%H${FIELD_SEP}%h${FIELD_SEP}%P${FIELD_SEP}%an${FIELD_SEP}%ae${FIELD_SEP}%at${FIELD_SEP}%cn${FIELD_SEP}%ce${FIELD_SEP}%ct${FIELD_SEP}%D${FIELD_SEP}%s${FIELD_SEP}%b${RECORD_SEP}`,
      safeHash,
    ],
    { deadline },
  );
  const detail = parseCombinedCommitOutput(res.stdout);
  if (detail.hash) {
    setCommitDetailCache(`${normalizePathKey(repoRoot)}|${detail.hash}`, detail);
    if (safeHash !== detail.hash) {
      setCommitDetailCache(cacheKey, detail);
    }
  }
  return detail;
}

export async function getCommitFileDiff({ cwd, hash, file, oldPath }) {
  const deadline = createDeadline();
  const { repoRoot } = await resolveGitContext(cwd, deadline);
  if (typeof hash !== "string" || !HASH_RE.test(hash.trim())) {
    throw new GitServiceError("INVALID_HASH", "Invalid commit hash.");
  }
  const safeHash = hash.trim();
  const args = [
    "-c",
    "diff.noprefix=false",
    "show",
    "--diff-merges=first-parent",
    "--format=",
    "--unified=3",
    "--no-color",
    "-M",
    safeHash,
  ];
  let normalizedFile = null;
  let normalizedOld = null;
  if (typeof file === "string" && file.trim()) {
    const { normalized } = validateRepoFilePath(repoRoot, file);
    normalizedFile = normalized;
    const paths = diffPaths(repoRoot, file, oldPath, normalized);
    if (paths.length === 2) normalizedOld = paths[0];
    args.push("--", ...paths);
  }
  const cacheKey = `${normalizePathKey(repoRoot)}|${safeHash}|${normalizedFile || "*"}|${normalizedOld || ""}`;
  const cached = getCommitDiffCache(cacheKey);
  if (cached) return cached;

  const res = await runGit(repoRoot, args, { deadline });
  const result = {
    hash: safeHash,
    file: file || null,
    ...truncateDiff(res.stdout),
  };
  setCommitDiffCache(cacheKey, result);
  return result;
}

function unquoteGitPath(raw) {
  if (!raw.startsWith('"') || !raw.endsWith('"')) return raw;
  const inner = raw.slice(1, -1);
  const bytes = [];
  for (let i = 0; i < inner.length; i += 1) {
    if (inner[i] === "\\" && i + 1 < inner.length) {
      const next = inner[i + 1];
      if (next >= "0" && next <= "7" && i + 3 < inner.length) {
        const oct = inner.slice(i + 1, i + 4);
        if (/^[0-7]{3}$/.test(oct)) {
          bytes.push(Number.parseInt(oct, 8));
          i += 3;
          continue;
        }
      }
      const esc = { n: 10, r: 13, t: 9, b: 8, f: 12, v: 11, a: 7, "\\": 92, '"': 34 };
      bytes.push(esc[next] ?? next.charCodeAt(0));
      i += 1;
    } else {
      for (const b of Buffer.from(inner[i], "utf8")) bytes.push(b);
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

function parseDiffGitHeader(header, section, expectedItems) {
  const rest = header.slice("diff --git ".length).trim();
  const matches = [];
  for (const item of expectedItems) {
    const aName = item.normalizedOld || item.normalized;
    const bName = item.normalized;
    if (rest === `a/${aName} b/${bName}` || rest === `a/${bName} b/${bName}`) {
      matches.push({ aPath: aName, bPath: bName });
    }
  }
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    // Disambiguate colliding rename headers via rename from/to lines; skip if still ambiguous.
    const rf = /^rename from (.+)$/m.exec(section);
    const rt = /^rename to (.+)$/m.exec(section);
    if (rf && rt) {
      const from = unquoteGitPath(rf[1].replace(/\r$/, ""));
      const to = unquoteGitPath(rt[1].replace(/\r$/, ""));
      const exact = matches.filter((m) => m.aPath === from && m.bPath === to);
      if (exact.length === 1) return exact[0];
    }
    return null;
  }
  // Quoted git paths: "a/..." "b/..." or mixed quoted/unquoted.
  const quoted = /^("(?:[^"\\]|\\.)*"|\S+)\s+("(?:[^"\\]|\\.)*"|\S+)$/.exec(rest);
  if (quoted) {
    const aRaw = unquoteGitPath(quoted[1]);
    const bRaw = unquoteGitPath(quoted[2]);
    if (aRaw.startsWith("a/") && bRaw.startsWith("b/")) {
      return { aPath: aRaw.slice(2), bPath: bRaw.slice(2) };
    }
  }
  return null;
}

function splitBatchCommitDiff(rawDiff, expectedItems) {
  const byPath = new Map();
  if (!rawDiff) return byPath;
  const sections = rawDiff.split(/(?=^diff --git )/m);
  for (const section of sections) {
    if (!section.startsWith("diff --git ")) continue;
    const nl = section.indexOf("\n");
    const header = (nl >= 0 ? section.slice(0, nl) : section).replace(/\r$/, "");
    const parsed = parseDiffGitHeader(header, section, expectedItems);
    if (parsed) {
      byPath.set(parsed.bPath, section);
      if (parsed.aPath !== parsed.bPath && !byPath.has(parsed.aPath)) {
        byPath.set(parsed.aPath, section);
      }
    }
  }
  return byPath;
}

function setOwnProperty(obj, key, value) {
  Object.defineProperty(obj, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

export async function getCommitFileDiffs({ cwd, hash, files }) {
  const deadline = createDeadline();
  const { repoRoot } = await resolveGitContext(cwd, deadline);
  if (typeof hash !== "string" || !HASH_RE.test(hash.trim())) {
    throw new GitServiceError("INVALID_HASH", "Invalid commit hash.");
  }
  const safeHash = hash.trim();
  const list = Array.isArray(files) ? files : [];
  const results = Object.create(null);
  let totalIpcBytes = 0;
  let resultCount = 0;
  const missing = [];
  const pathSet = new Set();

  const tryAddResult = (file, value) => {
    const entryBytes = Buffer.byteLength(JSON.stringify(file), "utf8") + Buffer.byteLength(JSON.stringify(value), "utf8") + 16;
    if (totalIpcBytes + entryBytes > MAX_BATCH_IPC_BYTES) {
      return false;
    }
    setOwnProperty(results, file, value);
    totalIpcBytes += entryBytes;
    resultCount += 1;
    return true;
  };

  for (const item of list) {
    const file = typeof item === "string" ? item : item?.path;
    const oldPath = typeof item === "object" && item ? item.oldPath : null;
    if (typeof file !== "string" || !file.trim() || file === "__proto__") continue;
    const { normalized } = validateRepoFilePath(repoRoot, file);
    const paths = diffPaths(repoRoot, file, oldPath, normalized);
    const normalizedOld = paths.length === 2 ? paths[0] : null;
    const cacheKey = `${normalizePathKey(repoRoot)}|${safeHash}|${normalized}|${normalizedOld || ""}`;
    const cached = getCommitDiffCache(cacheKey);
    if (cached) {
      tryAddResult(file, cached);
    } else if (missing.length < MAX_BATCH_FILES) {
      missing.push({ file, normalized, normalizedOld, cacheKey });
      for (const p of paths) pathSet.add(p);
    }
  }

  if (missing.length > 0 && totalIpcBytes < MAX_BATCH_IPC_BYTES) {
    const res = await runGit(
      repoRoot,
      [
        "-c",
        "diff.noprefix=false",
        "show",
        "--diff-merges=first-parent",
        "--format=",
        "--unified=3",
        "--no-color",
        "-M",
        safeHash,
        "--",
        ...pathSet,
      ],
      { deadline },
    );
    const split = splitBatchCommitDiff(res.stdout, missing);
    for (const item of missing) {
      const raw = split.get(item.normalized) ?? (item.normalizedOld ? split.get(item.normalizedOld) : undefined);
      if (raw === undefined) continue;
      // Own copy via Buffer to detach from V8 SlicedString parent before caching or returning.
      const truncated = truncateDiff(Buffer.from(raw, "utf8").toString("utf8"));
      const value = {
        hash: safeHash,
        file: item.file,
        ...truncated,
      };
      setCommitDiffCache(item.cacheKey, value);
      tryAddResult(item.file, value);
    }
  }

  return { hash: safeHash, diffs: results };
}

function readHeadBytes(filePath, maxBytes) {
  const fd = openSync(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytesRead = readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    closeSync(fd);
  }
}

export async function getWorkingTreeDiff({ cwd, file, oldPath, section = "unstaged" }) {
  const deadline = createDeadline();
  const { repoRoot } = await resolveGitContext(cwd, deadline);
  const { normalized, abs } = validateRepoFilePath(repoRoot, file);
  const paths = diffPaths(repoRoot, file, oldPath, normalized);

  if (section === "staged" || section === "unstaged") {
    const res = await runGit(
      repoRoot,
      [
        "diff",
        ...(section === "staged" ? ["--cached"] : []),
        "--unified=3",
        "--no-color",
        "-M",
        "--",
        ...paths,
      ],
      { deadline },
    );
    return { file: normalized, section, ...truncateDiff(res.stdout) };
  }

  if (section === "untracked") {
    const stat = safeStat(abs);
    if (!stat || !stat.isFile()) {
      return { file: normalized, section, diff: "", truncated: false };
    }
    const truncated = stat.size > MAX_UNTRACKED_BYTES;
    const buf = readHeadBytes(abs, Math.min(stat.size, MAX_UNTRACKED_BYTES));
    const sampleLen = Math.min(buf.length, 8192);
    for (let i = 0; i < sampleLen; i += 1) {
      if (buf[i] === 0) {
        return {
          file: normalized,
          section,
          diff: `diff --git a/${normalized} b/${normalized}\nnew file\nBinary files /dev/null and b/${normalized} differ\n`,
          truncated: false,
          binary: true,
        };
      }
    }
    const text = buf.toString("utf8");
    const lines = text.split(/\r?\n/);
    if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    const header = [
      `diff --git a/${normalized} b/${normalized}`,
      "new file mode 100644",
      "--- /dev/null",
      `+++ b/${normalized}`,
      `@@ -0,0 +1,${lines.length} @@`,
    ];
    const body = lines.map((line) => `+${line}`);
    return {
      file: normalized,
      section,
      diff: `${[...header, ...body].join("\n")}\n`,
      truncated,
    };
  }

  throw new GitServiceError("INVALID_SECTION", `Unsupported diff section: ${section}`);
}

function loadState(stateFile) {
  try {
    if (!existsSync(stateFile)) return { activeCwd: null, recentRepos: [] };
    const parsed = JSON.parse(readFileSync(stateFile, "utf8"));
    return {
      activeCwd: typeof parsed?.activeCwd === "string" ? parsed.activeCwd : null,
      recentRepos: Array.isArray(parsed?.recentRepos)
        ? parsed.recentRepos.filter((x) => typeof x === "string")
        : [],
    };
  } catch {
    return { activeCwd: null, recentRepos: [] };
  }
}

function saveState(stateFile, state) {
  try {
    mkdirSync(resolve(stateFile, ".."), { recursive: true });
    writeFileSync(stateFile, JSON.stringify(state, null, 2), "utf8");
  } catch {
    // Non-fatal persistence failure
  }
}

export function discoverChildRepos(parentDir) {
  if (typeof parentDir !== "string" || !parentDir.trim() || !isAbsolute(parentDir.trim())) {
    return [];
  }
  const root = resolve(parentDir.trim());
  const st = safeStat(root);
  if (!st || !st.isDirectory()) return [];
  try {
    const entries = readdirSync(root, { withFileTypes: true });
    const repos = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const childPath = join(root, entry.name);
      if (existsSync(join(childPath, ".git"))) {
        repos.push({ name: entry.name, path: childPath });
      }
      if (repos.length >= 30) break;
    }
    repos.sort((a, b) => a.name.localeCompare(b.name));
    return repos;
  } catch {
    return [];
  }
}

export async function activate(ctx) {
  const stateFile = join(ctx.dataDir, "state.json");
  const state = loadState(stateFile);

  const recordRepo = (repoRoot) => {
    if (!repoRoot) return;
    if (state.recentRepos[0] === repoRoot) return;
    const next = [repoRoot, ...state.recentRepos.filter((p) => p !== repoRoot)].slice(
      0,
      MAX_RECENT_REPOS,
    );
    state.recentRepos = next;
    saveState(stateFile, state);
  };

  // Return structured errors instead of throwing so CodexHost IPC never masks real reasons
  // behind "Extension backend could not complete the call".
  const safeHandle = (method, handler) => {
    ctx.handle(method, async (params) => {
      try {
        return await handler(params);
      } catch (error) {
        return {
          ok: false,
          code: error instanceof GitServiceError ? error.code : "BACKEND_ERROR",
          error: error instanceof Error ? error.message : String(error),
        };
      }
    });
  };

  safeHandle("git.getState", async () => {
    const existing = state.recentRepos.filter((p) => existsSync(p));
    return {
      activeCwd: state.activeCwd && existsSync(state.activeCwd) ? state.activeCwd : existing[0] || null,
      recentRepos: existing,
    };
  });

  safeHandle("git.setActiveCwd", async (params) => {
    const raw = typeof params?.cwd === "string" ? params.cwd.trim() : "";
    if (!raw) return { activeCwd: state.activeCwd, recentRepos: state.recentRepos };
    if (state.activeCwd !== raw) {
      state.activeCwd = raw;
      try {
        const root = await resolveRepoRoot(raw);
        recordRepo(root);
      } catch {
        saveState(stateFile, state);
      }
    }
    return { activeCwd: state.activeCwd, recentRepos: state.recentRepos };
  });

  safeHandle("git.overview", async (params) => {
    const deadline = createDeadline();
    const requestedCwd =
      typeof params?.cwd === "string" && params.cwd.trim() ? params.cwd.trim() : state.activeCwd;
    const query = {
      branch: params?.branch || "all",
      branches: params?.branches,
      hiddenBranches: params?.hiddenBranches,
      search: params?.search || "",
      limit: params?.limit ?? 120,
      skip: params?.skip ?? 0,
      force: Boolean(params?.force),
      deadline,
    };
    try {
      const overview = await getGitOverview({ cwd: requestedCwd || "", ...query });
      recordRepo(overview.repoRoot);
      const siblingRepos = discoverChildRepos(resolve(overview.repoRoot, ".."));
      return {
        ...overview,
        ...(siblingRepos.length > 1 ? { discoveredRepos: siblingRepos } : {}),
      };
    } catch (error) {
      if (error instanceof GitServiceError && error.code === "NOT_A_GIT_REPO" && requestedCwd) {
        const discovered = discoverChildRepos(requestedCwd);
        if (discovered.length > 0) {
          const preferred =
            state.recentRepos.find((recent) => discovered.some((item) => item.path === recent)) ||
            discovered[0].path;
          const overview = await getGitOverview({ cwd: preferred, ...query });
          recordRepo(overview.repoRoot);
          return {
            ...overview,
            discoveredRepos: discovered,
            workspaceDir: requestedCwd,
          };
        }
      }
      throw error;
    }
  });

  safeHandle("git.commit", async (params) => {
    return getCommitDetails({
      cwd: params?.cwd || state.activeCwd || "",
      hash: params?.hash || "",
    });
  });

  safeHandle("git.commitDiff", async (params) => {
    return getCommitFileDiff({
      cwd: params?.cwd || state.activeCwd || "",
      hash: params?.hash || "",
      file: params?.file || "",
      oldPath: params?.oldPath,
    });
  });

  safeHandle("git.commitDiffs", async (params) => {
    return getCommitFileDiffs({
      cwd: params?.cwd || state.activeCwd || "",
      hash: params?.hash || "",
      files: params?.files || [],
    });
  });

  safeHandle("git.workingDiff", async (params) => {
    return getWorkingTreeDiff({
      cwd: params?.cwd || state.activeCwd || "",
      file: params?.file || "",
      oldPath: params?.oldPath,
      section: params?.section || "unstaged",
    });
  });

  return () => {
    disposeBackendCaches();
  };
}
