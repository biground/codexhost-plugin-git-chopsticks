import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const GIT_MAX_BUFFER = 16 * 1024 * 1024;
const MAX_DIFF_BYTES = 512 * 1024;
const MAX_UNTRACKED_BYTES = 256 * 1024;
const MAX_RECENT_REPOS = 20;
const HASH_RE = /^[0-9a-f]{4,40}$/i;
const FIELD_SEP = "\x1f";
const RECORD_SEP = "\x1e";
const LOG_FORMAT = `--format=${RECORD_SEP}%H${FIELD_SEP}%h${FIELD_SEP}%P${FIELD_SEP}%an${FIELD_SEP}%ae${FIELD_SEP}%at${FIELD_SEP}%s${FIELD_SEP}%D`;

export class GitServiceError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

async function runGit(cwd, args, { allowExitCodes = [0] } = {}) {
  try {
    const { stdout, stderr } = await execFileAsync("git", ["-c", "core.quotepath=false", ...args], {
      cwd,
      maxBuffer: GIT_MAX_BUFFER,
      windowsHide: true,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        LC_ALL: "C",
      },
    });
    return { stdout, stderr, exitCode: 0 };
  } catch (error) {
    if (error && error.code === "ENOENT") {
      throw new GitServiceError("GIT_NOT_FOUND", "git executable was not found on PATH.");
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

export async function resolveRepoRoot(rawCwd) {
  if (typeof rawCwd !== "string" || rawCwd.trim().length === 0) {
    throw new GitServiceError("MISSING_CWD", "Missing required cwd parameter.");
  }
  const cwd = rawCwd.trim();
  if (!isAbsolute(cwd)) {
    throw new GitServiceError("INVALID_CWD", "cwd must be an absolute path.");
  }
  if (!existsSync(cwd)) {
    throw new GitServiceError("CWD_NOT_FOUND", `Directory does not exist: ${cwd}`);
  }
  if (!statSync(cwd).isDirectory()) {
    throw new GitServiceError("CWD_NOT_DIRECTORY", `Path is not a directory: ${cwd}`);
  }
  const res = await runGit(cwd, ["rev-parse", "--show-toplevel"], { allowExitCodes: [0, 128] });
  if (res.exitCode !== 0 || !res.stdout.trim()) {
    throw new GitServiceError("NOT_A_GIT_REPO", "Current workspace is not inside a Git repository.");
  }
  return resolve(res.stdout.trim());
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
  if (Buffer.byteLength(text, "utf8") <= MAX_DIFF_BYTES) {
    return { diff: text, truncated: false };
  }
  const sliced = Buffer.from(text, "utf8").subarray(0, MAX_DIFF_BYTES).toString("utf8");
  return { diff: sliced, truncated: true };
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
  return output.split("\0\0").filter(Boolean).map((record) => {
    const [location, ...fields] = record.split("\0");
    const path = resolve(location.slice("worktree ".length));
    const branch = fields.find((field) => field.startsWith("branch refs/heads/"));
    return {
      path,
      name: basename(path),
      branch: branch ? branch.slice("branch refs/heads/".length) : "",
      current: relative(repoRoot, path) === "",
    };
  });
}

function parseSubmodules(output, config, repoRoot) {
  const names = new Map();
  for (const entry of config.split("\0")) {
    const split = entry.indexOf("\n");
    if (split < 0) continue;
    names.set(entry.slice(split + 1), entry.slice("submodule.".length, split - ".path".length));
  }
  const configuredPaths = [...names.keys()].sort((a, b) => b.length - a.length);
  const states = { " ": "clean", "-": "uninitialized", "+": "modified", U: "conflict" };
  return output.split(/\r?\n/).flatMap((line) => {
    const match = /^([ +U-])([\da-f]{40,64}) (.+)$/.exec(line);
    if (!match) return [];
    const [, status, hash, description] = match;
    const path = configuredPaths.find((item) => description === item || description.startsWith(`${item} (`))
      ?? description.replace(/ \(.*\)$/, "");
    return [{ name: names.get(path) ?? path, path, fullPath: resolve(repoRoot, path), hash, state: states[status] }];
  });
}

function refList(values) {
  return Array.isArray(values) ? values.filter((ref) => typeof ref === "string")
    .map((ref) => ref.trim()).filter((ref) => ref && !/^[-^]/.test(ref)) : [];
}

export async function getGitOverview({
  cwd,
  branch = "all",
  branches: requestedBranches,
  hiddenBranches,
  search = "",
  limit = 120,
  skip = 0,
}) {
  const repoRoot = await resolveRepoRoot(cwd);
  const safeLimit = Math.max(10, Math.min(500, Number.parseInt(String(limit), 10) || 120));
  const safeSkip = Math.max(0, Number.parseInt(String(skip), 10) || 0);

  const optionalGit = (args) => runGit(repoRoot, args).then(({ stdout }) => stdout, () => "");
  const submoduleInfo = existsSync(join(repoRoot, ".gitmodules")) ? Promise.all([
    optionalGit(["submodule", "status"]),
    optionalGit(["config", "--null", "--file", ".gitmodules", "--get-regexp", "^submodule\\..*\\.path$"]),
  ]) : ["", ""];
  const [headRes, branchListRes, statusRes, tagOutput, worktreeOutput, stashOutput, [submoduleOutput, submoduleConfig]] = await Promise.all([
    runGit(repoRoot, ["status", "--porcelain=v2", "--branch", "-z"], { allowExitCodes: [0, 128] }),
    runGit(
      repoRoot,
      [
        "for-each-ref",
        "--sort=-committerdate",
        "--format=%(refname:short)\x1f%(refname)\x1f%(HEAD)\x1f%(symref)",
        "refs/heads",
        "refs/remotes",
      ],
      { allowExitCodes: [0, 128] },
    ),
    runGit(repoRoot, ["status", "--porcelain=v1", "-uall", "-z"], { allowExitCodes: [0, 128] }),
    optionalGit(["tag", "--sort=-creatordate"]),
    optionalGit(["worktree", "list", "--porcelain", "-z"]),
    optionalGit(["stash", "list", "--max-count=50", `--format=%H${FIELD_SEP}%gd${FIELD_SEP}%gs`]),
    submoduleInfo,
  ]);

  let currentBranch = "";
  let headOid = "";
  let upstream = null;
  let ahead = 0;
  let behind = 0;
  for (const line of headRes.stdout.split("\0")) {
    if (line.startsWith("# branch.oid ")) {
      headOid = line.slice("# branch.oid ".length).trim();
    } else if (line.startsWith("# branch.head ")) {
      currentBranch = line.slice("# branch.head ".length).trim();
    } else if (line.startsWith("# branch.upstream ")) {
      upstream = line.slice("# branch.upstream ".length).trim();
    } else if (line.startsWith("# branch.ab ")) {
      const m = /\+(\d+)\s+-(\d+)/.exec(line);
      if (m) {
        ahead = Number.parseInt(m[1], 10) || 0;
        behind = Number.parseInt(m[2], 10) || 0;
      }
    }
  }

  const branches = [];
  const branchAliases = new Map();
  for (const line of branchListRes.stdout.split("\n")) {
    if (!line.trim()) continue;
    const [shortName, fullRef, headFlag, target] = line.split(FIELD_SEP);
    if (target) branchAliases.set(fullRef, target);
    if (!shortName || (target && fullRef.startsWith("refs/remotes/") && shortName.endsWith("/HEAD"))) continue;
    branches.push({
      name: shortName,
      ref: fullRef,
      remote: fullRef?.startsWith("refs/remotes/") ?? false,
      current: headFlag === "*",
    });
  }

  const changes = parsePorcelainStatusZ(statusRes.stdout);

  const cleanBranch = typeof branch === "string" ? branch.trim() : "all";
  let revision = "--all";
  if (cleanBranch === "head" || cleanBranch === "HEAD") {
    revision = "HEAD";
  } else if (cleanBranch && cleanBranch !== "all" && !cleanBranch.startsWith("-")) {
    revision = cleanBranch;
  }
  const selectedRefs = refList(requestedBranches);
  const hiddenNames = new Set(refList(hiddenBranches));
  const excluded = new Set(branches.filter(({ name, ref }) => hiddenNames.has(ref) || hiddenNames.has(name) ||
    hiddenNames.has(ref.replace(/^refs\/(heads|remotes)\//, ""))).map(({ ref }) => ref));
  if (branches.some(({ ref, current }) => current && excluded.has(ref))) excluded.add("HEAD");
  for (const [alias, target] of branchAliases) {
    if (excluded.has(target)) excluded.add(alias);
  }
  const revisions = selectedRefs.length ? ["--end-of-options", ...selectedRefs]
    : revision === "--all" ? [...[...excluded].map((ref) => `--exclude=${ref}`), "--all"] : [revision];

  const cleanSearch = typeof search === "string" ? search.trim() : "";
  let commits = [];
  // An unborn HEAD has no history, while --all can still include other refs.
  if (selectedRefs.length || revision !== "HEAD" || headOid !== "(initial)") {
    if (cleanSearch) {
      const logArgs = [
        "log", "-F", "--regexp-ignore-case", "--author-date-order",
        `--max-count=${safeSkip + safeLimit + 1}`, LOG_FORMAT,
      ];
      const searches = [
        runGit(repoRoot, [...logArgs, `--grep=${cleanSearch}`, ...revisions, "--"]),
        runGit(repoRoot, [...logArgs, `--author=${cleanSearch}`, ...revisions, "--"]),
      ];
      const matches = await Promise.all(searches).catch(async (error) => {
        // Both Git processes must release the repository before reporting failure.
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
      const { stdout } = await runGit(repoRoot, [
        "log", "--topo-order", `--max-count=${safeLimit + 1}`, `--skip=${safeSkip}`,
        LOG_FORMAT, ...revisions, "--",
      ]);
      commits = parseLogCommits(stdout);
    }
  }

  if (cleanSearch && commits.length === 0 && HASH_RE.test(cleanSearch) && safeSkip === 0) {
    const directRes = await runGit(repoRoot, ["show", "-s", LOG_FORMAT, cleanSearch],
      { allowExitCodes: [0, 128] },
    );
    if (directRes.exitCode === 0) {
      commits = parseLogCommits(directRes.stdout);
      if (commits.length && !selectedRefs.length && revision === "--all" && excluded.size) {
        const hash = commits[0].hash;
        const { stdout } = await runGit(repoRoot, ["for-each-ref", `--contains=${hash}`, "--format=%(refname)"]);
        const visible = stdout.trim().split(/\r?\n/).some((ref) => ref && !excluded.has(ref));
        const detachedHead = !visible && currentBranch === "(detached)"
          ? await runGit(repoRoot, ["merge-base", "--is-ancestor", hash, "HEAD"], { allowExitCodes: [0, 1] })
          : null;
        if (!visible && detachedHead?.exitCode !== 0) commits = [];
      }
    }
  }

  const hasMore = commits.length > safeLimit;
  const pageCommits = hasMore ? commits.slice(0, safeLimit) : commits;

  return {
    repoRoot,
    repoName: basename(repoRoot),
    branch: currentBranch || (headOid ? headOid.slice(0, 7) : "HEAD"),
    headOid,
    upstream,
    ahead,
    behind,
    branches,
    tags: tagOutput.split(/\r?\n/).filter(Boolean).slice(0, 100),
    worktrees: parseWorktrees(worktreeOutput, repoRoot),
    submodules: parseSubmodules(submoduleOutput, submoduleConfig, repoRoot),
    stashes: stashOutput.split(/\r?\n/).filter(Boolean).map((line) => {
      const [hash, ref, ...message] = line.split(FIELD_SEP);
      return { hash, ref, message: message.join(FIELD_SEP) };
    }),
    changes,
    commits: pageCommits,
    hasMore,
  };
}

export async function getCommitDetails({ cwd, hash }) {
  const repoRoot = await resolveRepoRoot(cwd);
  if (typeof hash !== "string" || !HASH_RE.test(hash.trim())) {
    throw new GitServiceError("INVALID_HASH", "Invalid commit hash.");
  }
  const safeHash = hash.trim();

  const metaRes = await runGit(repoRoot, [
    "show",
    "-s",
    `--format=%H${FIELD_SEP}%h${FIELD_SEP}%P${FIELD_SEP}%an${FIELD_SEP}%ae${FIELD_SEP}%at${FIELD_SEP}%cn${FIELD_SEP}%ce${FIELD_SEP}%ct${FIELD_SEP}%D${FIELD_SEP}%s${FIELD_SEP}%b`,
    safeHash,
  ]);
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
  ] = metaRes.stdout.split(FIELD_SEP);
  const parents = parentsRaw ? parentsRaw.trim().split(/\s+/) : [];
  // With -m, diff-tree may emit a diff for each parent despite --first-parent.
  const trees = parents.length > 1 ? [parents[0], safeHash] : [safeHash];
  const [statusRes, numstatRes] = await Promise.all([
    runGit(repoRoot, [
      "diff-tree",
      "-m",
      "--first-parent",
      "--no-commit-id",
      "--name-status",
      "-r",
      "-M",
      "--root",
      "-z",
      ...trees,
    ]),
    runGit(repoRoot, [
      "diff-tree",
      "-m",
      "--first-parent",
      "--no-commit-id",
      "--numstat",
      "-r",
      "-M",
      "--root",
      "-z",
      ...trees,
    ]),
  ]);

  const statByPath = new Map();
  const numTokens = numstatRes.stdout.split("\0");
  for (let i = 0; i < numTokens.length; i += 1) {
    const tok = numTokens[i];
    if (!tok) continue;
    const tabParts = tok.split("\t");
    if (tabParts.length < 3) continue;
    const additions = tabParts[0] === "-" ? null : Number.parseInt(tabParts[0], 10) || 0;
    const deletions = tabParts[1] === "-" ? null : Number.parseInt(tabParts[1], 10) || 0;
    let filePath = tabParts[2];
    if (!filePath && i + 2 < numTokens.length) {
      filePath = numTokens[i + 2];
      i += 2;
    }
    if (filePath) {
      statByPath.set(filePath, {
        additions,
        deletions,
        binary: additions === null || deletions === null,
      });
    }
  }

  const files = [];
  const statusTokens = statusRes.stdout.split("\0").filter((t) => t.length > 0);
  for (let i = 0; i < statusTokens.length; i += 1) {
    const rawStatus = statusTokens[i];
    const code = rawStatus[0];
    if ((code === "R" || code === "C") && i + 2 < statusTokens.length) {
      const oldPath = statusTokens[i + 1];
      const newPath = statusTokens[i + 2];
      i += 2;
      const st = statByPath.get(newPath) || { additions: 0, deletions: 0, binary: false };
      files.push({
        status: code,
        path: newPath,
        oldPath,
        additions: st.additions,
        deletions: st.deletions,
        binary: st.binary,
      });
    } else if (i + 1 < statusTokens.length) {
      const filePath = statusTokens[i + 1];
      i += 1;
      const st = statByPath.get(filePath) || { additions: 0, deletions: 0, binary: false };
      files.push({
        status: code,
        path: filePath,
        additions: st.additions,
        deletions: st.deletions,
        binary: st.binary,
      });
    }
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

export async function getCommitFileDiff({ cwd, hash, file, oldPath }) {
  const repoRoot = await resolveRepoRoot(cwd);
  if (typeof hash !== "string" || !HASH_RE.test(hash.trim())) {
    throw new GitServiceError("INVALID_HASH", "Invalid commit hash.");
  }
  const safeHash = hash.trim();
  const args = ["show", "-m", "--first-parent", "--format=", "--unified=3", "--no-color", "-M", safeHash];
  if (typeof file === "string" && file.trim()) {
    const { normalized } = validateRepoFilePath(repoRoot, file);
    args.push("--", ...diffPaths(repoRoot, file, oldPath, normalized));
  }
  const res = await runGit(repoRoot, args);
  return {
    hash: safeHash,
    file: file || null,
    ...truncateDiff(res.stdout),
  };
}

export async function getWorkingTreeDiff({ cwd, file, oldPath, section = "unstaged" }) {
  const repoRoot = await resolveRepoRoot(cwd);
  const { normalized, abs } = validateRepoFilePath(repoRoot, file);
  const paths = diffPaths(repoRoot, file, oldPath, normalized);

  if (section === "staged" || section === "unstaged") {
    const res = await runGit(repoRoot, [
      "diff",
      ...(section === "staged" ? ["--cached"] : []),
      "--unified=3",
      "--no-color",
      "-M",
      "--",
      ...paths,
    ]);
    return { file: normalized, section, ...truncateDiff(res.stdout) };
  }

  if (section === "untracked") {
    if (!existsSync(abs)) {
      return { file: normalized, section, diff: "", truncated: false };
    }
    const stat = statSync(abs);
    if (!stat.isFile()) {
      return { file: normalized, section, diff: "", truncated: false };
    }
    const truncated = stat.size > MAX_UNTRACKED_BYTES;
    const buf = readFileSync(abs).subarray(0, MAX_UNTRACKED_BYTES);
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
  if (!existsSync(root)) return [];
  try {
    if (!statSync(root).isDirectory()) return [];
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
    state.activeCwd = raw;
    try {
      const root = await resolveRepoRoot(raw);
      recordRepo(root);
    } catch {
      saveState(stateFile, state);
    }
    return { activeCwd: state.activeCwd, recentRepos: state.recentRepos };
  });

  safeHandle("git.overview", async (params) => {
    const requestedCwd =
      typeof params?.cwd === "string" && params.cwd.trim() ? params.cwd.trim() : state.activeCwd;
    const query = {
      branch: params?.branch || "all",
      branches: params?.branches,
      hiddenBranches: params?.hiddenBranches,
      search: params?.search || "",
      limit: params?.limit ?? 120,
      skip: params?.skip ?? 0,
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

  safeHandle("git.workingDiff", async (params) => {
    return getWorkingTreeDiff({
      cwd: params?.cwd || state.activeCwd || "",
      file: params?.file || "",
      oldPath: params?.oldPath,
      section: params?.section || "unstaged",
    });
  });

  return () => {
    // No persistent timers or child processes to release.
  };
}
