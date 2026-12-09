import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  GitServiceError,
  activate,
  disposeBackendCaches,
  getCommitDetails,
  getCommitFileDiff,
  getCommitFileDiffs,
  getGitOverview,
  getWorkingTreeDiff,
  parseDecorations,
  parsePorcelainStatusV2Z,
  parsePorcelainStatusZ,
} from "../backend/index.mjs";
import { computeGraphLayout } from "../shared/graph-layout.mjs";
import { parseUnifiedDiff } from "../shared/diff-parser.mjs";
import { createGraphSvgCell, mountGitGraphView } from "../shared/git-view.mjs";
import { activate as activateWeb } from "../web/index.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function git(cwd, args, env = {}) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test Author",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test Author",
      GIT_COMMITTER_EMAIL: "test@example.com",
      ...env,
    },
  });
}

function createEmptyFixtureRepo(t) {
  const dir = mkdtempSync(join(tmpdir(), "cxgg-v2-repo-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  git(dir, ["init", "-b", "main"]);
  git(dir, ["config", "user.name", "Test Author"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  git(dir, ["config", "core.autocrlf", "false"]);
  return dir;
}

function createFixtureRepo(t) {
  const dir = createEmptyFixtureRepo(t);
  writeFileSync(join(dir, "README.md"), "# Hello\nline2\n", "utf8");
  git(dir, ["add", "README.md"]);
  git(dir, ["commit", "-m", "chore: initial commit"]);

  git(dir, ["checkout", "-b", "feature/tree"]);
  writeFileSync(join(dir, "feature.txt"), "feature line 1\n", "utf8");
  git(dir, ["add", "feature.txt"]);
  git(dir, ["commit", "-m", "feat: add feature file"]);

  git(dir, ["checkout", "main"]);
  writeFileSync(join(dir, "README.md"), "# Hello\nline2\nmain line 3\n", "utf8");
  git(dir, ["add", "README.md"]);
  git(dir, ["commit", "-m", "docs: update readme on main"]);

  git(dir, ["merge", "--no-ff", "feature/tree", "-m", "merge: feature/tree into main"]);
  git(dir, ["tag", "v1.0.0"]);

  writeFileSync(join(dir, "staged.txt"), "staged content\n", "utf8");
  git(dir, ["add", "staged.txt"]);
  writeFileSync(join(dir, "README.md"), "# Hello\nline2\nmain line 3\nunstaged line\n", "utf8");
  writeFileSync(join(dir, "untracked.txt"), "hello untracked\nsecond line\n", "utf8");

  return dir;
}

class ViewNode {
  attrs = {};
  children = [];
  listeners = {};
  style = { setProperty: (key, value) => { this.style[key] = value; } };
  className = "";
  classList = {
    contains: (name) => this.className.split(" ").includes(name),
    add: (name) => this.classList.toggle(name, true),
    remove: (name) => this.classList.toggle(name, false),
    toggle: (name, enabled = !this.classList.contains(name)) => {
      const names = this.className.split(" ").filter((part) => part && part !== name);
      if (enabled) names.push(name);
      this.className = names.join(" ");
    },
  };

  constructor(tag) { this.tag = tag; }
  setAttribute(key, value) { this.attrs[key] = value; }
  get title() { return this.attrs.title; }
  set title(value) { this.attrs.title = value; }
  get value() { return this.inputValue ?? this.attrs.value ?? ""; }
  set value(value) { this.inputValue = value; }
  get text() { return this.textContent; }
  get textContent() { return this.children.map((child) => child.textContent).join("") || this.content || ""; }
  set textContent(value) { this.replaceChildren(); this.content = String(value); }
  get options() { return this.children; }
  get childElementCount() { return this.children.length; }
  get isConnected() { return this.tag === "container" || Boolean(this.parent?.isConnected); }
  get parentElement() { return this.parent ?? null; }
  get firstElementChild() { return this.children[0] ?? null; }
  get nextElementSibling() { return this.parent?.children[this.parent.children.indexOf(this) + 1] ?? null; }
  getClientRects() { return this.isConnected ? [{ width: 400, left: 40, top: 550, bottom: 572 }] : []; }
  getBoundingClientRect() { return this.getClientRects()[0] ?? { width: 0 }; }
  contains(node) { return this === node || this.children.some((child) => child.contains(node)); }
  appendChild(child) {
    if (child.tag === "#fragment") this.append(...child.children);
    else this.insertBefore(child, null);
  }
  insertBefore(child, sibling) {
    child.remove();
    const index = sibling ? this.children.indexOf(sibling) : this.children.length;
    this.children.splice(index, 0, child);
    child.parent = this;
  }
  append(...children) {
    for (const child of children) this.appendChild(child);
  }
  replaceChildren(...children) {
    for (const child of this.children) child.parent = null;
    this.children = [];
    this.content = "";
    this.append(...children);
  }
  remove() {
    if (!this.parent) return;
    this.parent.children = this.parent.children.filter((child) => child !== this);
    this.parent = null;
  }
  addEventListener(event, listener) { this.listeners[event] = listener; }
  removeEventListener(event) { delete this.listeners[event]; }
  emit(event, fields = {}) {
    const record = { target: this, currentTarget: this, defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; }, stopPropagation() {}, ...fields };
    this.listeners[event]?.(record);
    return record;
  }
  click() { this.emit("click"); }
  focus() { document.activeElement = this; }
  scrollIntoView(options) { this.scrolled = options; }
  matches(selector) {
    if (selector === ":disabled") return Boolean(this.disabled);
    for (const [, excluded] of selector.matchAll(/:not\(([^)]+)\)/g)) {
      if (this.matches(excluded)) return false;
    }
    const simple = selector.replace(/:not\([^)]+\)/g, "");
    const tag = simple.match(/^[\w-]+/)?.[0];
    if (tag && this.tag !== tag) return false;
    for (const [, property] of simple.matchAll(/\.([\w-]+)/g)) {
      if (!this.classList.contains(property)) return false;
    }
    for (const [, attr, quote, value] of simple.matchAll(/\[([\w-]+)(?:=(["'])(.*?)\2)?\]/g)) {
      if (quote ? this.attrs[attr] !== value : !Object.hasOwn(this.attrs, attr)) return false;
    }
    return true;
  }
  closest(selector) {
    if (selector.split(", ").some((part) => this.matches(part))) return this;
    return this.parent?.closest(selector);
  }
  querySelectorAll(selector) {
    const selectors = selector.split(", ");
    const [first, ...rest] = selectors.length === 1 ? selector.split(" ") : [];
    if (rest.length) return this.querySelectorAll(first).flatMap((node) => node.querySelectorAll(rest.join(" ")));
    return this.children.flatMap((child) => [
      ...(selectors.some((part) => child.matches(part)) ? [child] : []),
      ...child.querySelectorAll(selector),
    ]);
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
}

function initViewDom(t, storage = new Map()) {
  const body = new ViewNode("container");
  globalThis.document = {
    body,
    documentElement: { lang: "en" },
    querySelectorAll: (selector) => body.querySelectorAll(selector),
    querySelector: (selector) => body.querySelector(selector),
    addEventListener: (...args) => body.addEventListener(...args),
    removeEventListener: (...args) => body.removeEventListener(...args),
    createElement: (tag) => new ViewNode(tag),
    createElementNS: (_, tag) => new ViewNode(tag),
    createDocumentFragment: () => new ViewNode("#fragment"),
    createTextNode: (text) => Object.assign(new ViewNode("#text"), { textContent: text }),
  };
  t.after(() => delete globalThis.document);
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true, value: {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, String(value)),
    },
  });
  t.after(() => delete globalThis.localStorage);
}

function initWebDom(t) {
  initViewDom(t);
  const observers = [];
  const frames = new Map();
  let frameId = 0;
  const add = (parent, attributes = [], tag = "div") => {
    const node = new ViewNode(tag);
    for (const attr of attributes) node.setAttribute(attr, "");
    parent.appendChild(node);
    return node;
  };
  Object.assign(globalThis, {
    window: Object.assign(new ViewNode("window"), { innerWidth: 800, innerHeight: 600 }),
    MutationObserver: class {
      constructor(callback) { this.callback = callback; observers.push(this); }
      observe(target, options) { Object.assign(this, { target, options }); }
      disconnect() { this.disconnected = true; }
    },
    requestAnimationFrame(callback) { frames.set(++frameId, callback); return frameId; },
    cancelAnimationFrame(id) { frames.delete(id); },
  });
  t.after(() => {
    for (const key of ["window", "MutationObserver", "requestAnimationFrame", "cancelAnimationFrame"]) {
      delete globalThis[key];
    }
  });
  const deliver = (target, addedNodes = [], removedNodes = [], type = "childList") =>
    observers.find((item) => item.target === document.body).callback([{ target, addedNodes, removedNodes, type }]);
  const flush = () => {
    const pending = [...frames.values()];
    frames.clear();
    for (const render of pending) render();
  };
  return { observers, frames, add, deliver, flush };
}

const stagedFile = { section: "staged", path: "new.txt", oldPath: "old.txt", status: "R" };
const worktree = { staged: [stagedFile], unstaged: [], untracked: [] };
const commit = (id, parents = [], refs = []) => {
  const hash = id.repeat(40);
  return { hash, shortHash: hash.slice(0, 7), subject: id, authorName: "Test", parents, refs };
};
const tick = () => new Promise((done) => setImmediate(done));

async function mountFixtureView(t, { commits = [commit("a")], changes = worktree, hasMore = false, storage } = {}) {
  initViewDom(t, storage);
  t.mock.method(globalThis, "setTimeout", (callback) => setImmediate(callback));
  t.mock.method(globalThis, "clearTimeout", clearImmediate);
  const container = new ViewNode("container");
  const detailFile = { ...stagedFile, additions: 1, deletions: 1 };
  const fixture = {
    data: { commits, changes, hasMore, branch: "main", branches: [] },
    diffLine: "before refresh",
    calls: [],
    closes: 0,
  };
  const view = mountGitGraphView(container, {
    initialCwd: ROOT,
    signal: new AbortController().signal,
    getLocale: () => "en",
    onClose: () => { fixture.closes += 1; },
    async invoke(method, params) {
      fixture.calls.push({ method, params });
      if (method === "git.overview") {
        if (params.skip && fixture.pageError) throw Error("page unavailable");
        return fixture.data;
      }
      if (method === "git.commit") {
        return { ...(commits.find((item) => item.hash === params.hash) || commit(params.hash[0])),
          files: fixture.files || [detailFile] };
      }
      return { diff: `diff --git a/old.txt b/new.txt\n@@ -1 +1 @@\n-old\n+${fixture.diffLine}\n` };
    },
  });
  t.after(() => view.dispose());
  await tick();
  const root = container.children[0];
  return Object.assign(fixture, {
    view, root,
    get: (selector) => root.querySelector(selector),
    findAll: (selector) => root.querySelectorAll(selector),
    press(key, target = root) {
      const event = root.emit("keydown", { key, target });
      if (key === "Enter" && target.tag === "button" && !event.defaultPrevented) target.click();
      return event;
    },
  });
}

describe("codexhost v2 extension: git-graph", () => {
  it("manifest.json and PNG assets satisfy v2 package constraints", () => {
    const manifest = JSON.parse(readFileSync(resolve(ROOT, "manifest.json"), "utf8"));
    assert.equal(manifest.manifestVersion, 2);
    assert.equal(manifest.id, "git-chopsticks");
    assert.ok(manifest.name.en && manifest.name["zh-CN"]);
    assert.ok(manifest.description.en && manifest.description["zh-CN"]);
    assert.ok(manifest.details.en && manifest.details["zh-CN"]);
    assert.equal(manifest.settingsSchema, undefined);

    const iconPath = resolve(ROOT, manifest.icon);
    assert.ok(existsSync(iconPath));
    assert.ok(statSync(iconPath).size <= 128 * 1024);

    for (const shot of manifest.screenshots) {
      const p = resolve(ROOT, shot);
      assert.ok(existsSync(p));
      assert.ok(statSync(p).size <= 512 * 1024);
    }
  });

  it("parses ref decorations and porcelain status", () => {
    const refs = parseDecorations("HEAD -> main, tag: v1.0.0, origin/main, feature");
    assert.equal(refs.length, 4);
    assert.equal(refs[0].type, "head");
    assert.equal(refs[1].type, "tag");

    const st = parsePorcelainStatusZ("M  a.txt\0 M b.txt\0?? c.txt\0");
    assert.equal(st.staged.length, 1);
    assert.equal(st.unstaged.length, 1);
    assert.equal(st.untracked.length, 1);
  });

  it("backend activate(ctx) handles overview, commit, diffs and state persistence", async (t) => {
    const repo = createFixtureRepo(t);
    const dataDir = mkdtempSync(join(tmpdir(), "cxgg-v2-data-"));
    t.after(() => rmSync(dataDir, { recursive: true, force: true }));

    const handlers = new Map();
    const dispose = await activate({
      extensionId: "git-graph",
      extensionDir: ROOT,
      dataDir,
      handle(method, fn) {
        handlers.set(method, fn);
      },
    });
    t.after(() => dispose?.());

    await handlers.get("git.setActiveCwd")({ cwd: repo });
    const state = await handlers.get("git.getState")();
    assert.equal(state.activeCwd, repo);
    assert.ok(state.recentRepos.length >= 1);

    const overview = await handlers.get("git.overview")({ cwd: repo });
    assert.equal(overview.branch, "main");
    assert.equal(overview.commits.length, 4);
    assert.equal(overview.changes.staged.length, 1);
    assert.equal(overview.changes.unstaged.length, 1);
    assert.equal(overview.changes.untracked.length, 1);

    const search = await handlers.get("git.overview")({ cwd: repo, search: "feature file" });
    assert.equal(search.commits.length, 1);

    const detail = await handlers.get("git.commit")({ cwd: repo, hash: search.commits[0].hash });
    assert.equal(detail.files[0].path, "feature.txt");

    const cdiff = await handlers.get("git.commitDiff")({
      cwd: repo,
      hash: search.commits[0].hash,
      file: "feature.txt",
    });
    assert.match(cdiff.diff, /\+feature line 1/);

    const wdiff = await handlers.get("git.workingDiff")({
      cwd: repo,
      file: "untracked.txt",
      section: "untracked",
    });
    assert.match(wdiff.diff, /\+hello untracked/);

    git(repo, ["reset", "--", "staged.txt"]);
    git(repo, ["mv", "README.md", "说明.md"]);
    git(repo, ["add", "--", "说明.md"]);
    const rename = { cwd: repo, file: "说明.md", oldPath: "README.md" };
    const stagedRename = await handlers.get("git.workingDiff")({ ...rename, section: "staged" });
    assert.match(stagedRename.diff, /rename from README\.md/);
    assert.match(stagedRename.diff, /rename to 说明\.md/);
    assert.doesNotMatch(stagedRename.diff, /new file mode/);
    assert.match(stagedRename.diff, /^\+unstaged line$/m);

    git(repo, ["commit", "-m", "docs: rename readme"]);
    const hash = git(repo, ["rev-parse", "HEAD"]).trim();
    const committedRename = await handlers.get("git.commitDiff")({ ...rename, hash });
    assert.match(committedRename.diff, /rename from README\.md/);
    assert.doesNotMatch(committedRename.diff, /new file mode/);
    assert.match(committedRename.diff, /^\+unstaged line$/m);

    await assert.rejects(
      () => getWorkingTreeDiff({ cwd: repo, file: "../escape.txt", section: "unstaged" }),
      (err) => err instanceof GitServiceError && err.code === "INVALID_FILE",
    );
    await assert.rejects(
      () => getCommitFileDiff({ ...rename, hash, oldPath: "../escape.txt" }),
      { code: "INVALID_FILE" },
    );
  });

  it("shows merge files, stats and diff against the first parent", async (t) => {
    const cwd = createFixtureRepo(t);
    const hash = git(cwd, ["rev-parse", "HEAD"]).trim();
    const detail = await getCommitDetails({ cwd, hash });
    assert.equal(detail.parents.length, 2);
    assert.deepEqual(detail.files.map(({ path, additions }) => [path, additions]), [["feature.txt", 1]]);
    const fileDiff = await getCommitFileDiff({ cwd, hash, file: detail.files[0].path });
    assert.match(fileDiff.diff, /^\+feature line 1$/m);
    const { diff } = await getCommitFileDiff({ cwd, hash });
    assert.match(diff, /^\+feature line 1$/m);
    assert.doesNotMatch(diff, /README\.md/);
  });

  it("prints Chinese paths without octal escapes in Git diff headers", async (t) => {
    const cwd = createFixtureRepo(t);
    git(cwd, ["config", "core.quotepath", "true"]);
    const file = "中文说明.txt";
    writeFileSync(join(cwd, file), "Chinese filename\n");
    git(cwd, ["add", "--", file]);
    const { diff } = await getWorkingTreeDiff({ cwd, file, section: "staged" });
    assert.match(diff, /^diff --git a\/中文说明\.txt b\/中文说明\.txt$/m);
    assert.doesNotMatch(diff, /\\[0-7]{3}/);
  });

  it("reports tags, linked worktrees and stashes from either worktree", async (t) => {
    const cwd = createFixtureRepo(t);
    const target = mkdtempSync(join(tmpdir(), "cxgg-linked-"));
    t.after(() => rmSync(target, { recursive: true, force: true }));
    git(cwd, ["worktree", "add", "-b", "fix/linked", target]);
    git(cwd, ["stash", "push", "-u", "-m", "pending work"]);
    const overview = await getGitOverview({ cwd });
    assert.ok(overview.tags.includes("v1.0.0"));
    assert.equal(overview.worktrees.length, 2);
    assert.equal(overview.worktrees.find((entry) => entry.current).path, cwd);
    assert.deepEqual(overview.worktrees.find((entry) => !entry.current),
      { path: target, name: basename(target), branch: "fix/linked", current: false });
    assert.equal(overview.stashes[0].ref, "stash@{0}");
    assert.match(overview.stashes[0].message, /pending work/);
    const hash = git(cwd, ["rev-parse", "stash@{0}"]).trim();
    assert.equal(overview.stashes[0].hash, hash);
    assert.match((await getCommitFileDiff({ cwd, hash, file: "README.md" })).diff, /\+unstaged line/);
    const linked = await getGitOverview({ cwd: target });
    assert.equal(linked.worktrees.find((entry) => entry.current).path, target);
    assert.equal(linked.branch, "fix/linked");
  });

  it("unions selected branch refs and excludes hidden branch tips from all history, including the checked-out branch", async (t) => {
    const cwd = createEmptyFixtureRepo(t);
    git(cwd, ["commit", "--allow-empty", "-m", "Common"]);
    git(cwd, ["checkout", "-b", "dev"]);
    git(cwd, ["commit", "--allow-empty", "-m", "Local dev only"]);
    const localHash = git(cwd, ["rev-parse", "HEAD"]).trim();
    git(cwd, ["checkout", "main"]);
    git(cwd, ["commit", "--allow-empty", "-m", "Main only"]);
    const remoteHash = git(cwd, ["commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "Remote dev only"]).trim();
    git(cwd, ["update-ref", "refs/remotes/origin/dev", remoteHash]);
    git(cwd, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/dev"]);
    git(cwd, ["checkout", "-b", "topic"]);
    git(cwd, ["commit", "--allow-empty", "-m", "Topic only"]);
    git(cwd, ["checkout", "dev"]);
    const query = { cwd, branches: ["dev", "refs/remotes/origin/dev"] };
    const includes = await getGitOverview({ ...query, search: "only", hiddenBranches: ["refs/heads/dev"] });
    assert.deepEqual(includes.commits.map((item) => item.subject).sort(), ["Local dev only", "Main only", "Remote dev only"]);
    const all = await getGitOverview({ cwd, hiddenBranches: ["dev", "refs/remotes/origin/dev"] });
    assert.deepEqual(all.commits.map((item) => item.subject).sort(), ["Common", "Main only", "Topic only"]);
    const remoteOnly = await getGitOverview({ cwd, hiddenBranches: ["origin/dev"], search: "main only" });
    assert.deepEqual(remoteOnly.commits.map((item) => item.subject), ["Main only"]);
    const noAlias = await getGitOverview({ cwd, hiddenBranches: ["origin/dev"], search: "remote dev only" });
    assert.deepEqual(noAlias.commits, []);
    const hiddenHash = await getGitOverview({ cwd, hiddenBranches: ["dev"], search: localHash });
    assert.deepEqual(hiddenHash.commits, []);
    const mainHash = git(cwd, ["rev-parse", "main"]).trim();
    const visibleHash = await getGitOverview({ cwd, hiddenBranches: ["dev"], search: mainHash });
    assert.deepEqual(visibleHash.commits.map((item) => item.hash), [mainHash]);
  });

  it("reports initialized, modified and uninitialized submodules with configured names and absolute paths", async (t) => {
    const origin = createEmptyFixtureRepo(t);
    git(origin, ["commit", "--allow-empty", "-m", "submodule base"]);
    const hash = git(origin, ["rev-parse", "HEAD"]).trim();
    const cwd = createEmptyFixtureRepo(t);
    const first = "assets/script/protos";
    const second = "vendor/optional module";
    git(cwd, ["-c", "protocol.file.allow=always", "submodule", "add", "--name", "schemas", origin, first]);
    git(cwd, ["-c", "protocol.file.allow=always", "submodule", "add", origin, second]);
    git(cwd, ["commit", "-m", "Add submodules"]);
    const clean = await getGitOverview({ cwd });
    assert.deepEqual(clean.submodules.find((entry) => entry.path === first),
      { name: "schemas", path: first, fullPath: resolve(cwd, first), hash, state: "clean" });
    git(resolve(cwd, first), ["commit", "--allow-empty", "-m", "submodule local change"]);
    const modifiedHash = git(resolve(cwd, first), ["rev-parse", "HEAD"]).trim();
    git(cwd, ["submodule", "deinit", "--", second]);
    const { submodules } = await getGitOverview({ cwd });
    assert.deepEqual(submodules.find((entry) => entry.path === first),
      { name: "schemas", path: first, fullPath: resolve(cwd, first), hash: modifiedHash, state: "modified" });
    assert.deepEqual(submodules.find((entry) => entry.path === second),
      { name: second, path: second, fullPath: resolve(cwd, second), hash, state: "uninitialized" });
  });

  it("searches Git messages and authors literally and keeps the hash fallback", async (t) => {
    const cwd = createEmptyFixtureRepo(t);
    git(cwd, ["commit", "--allow-empty", "-m", "plain fix foobbar"]);
    git(cwd, ["commit", "--allow-empty", "-m", "[fix] replace foo*bar"],
      { GIT_AUTHOR_DATE: "2025-01-01T00:00:00Z" });
    const literalHash = git(cwd, ["rev-parse", "HEAD"]).trim();
    git(cwd, ["commit", "--allow-empty", "--author", "Casey [Ops] <casey@example.com>", "-m", "deploy"],
      { GIT_AUTHOR_DATE: "2025-01-02T00:00:00Z" });
    for (const search of ["[fix]", "[FIX]", "foo*bar", "["]) {
      const result = await getGitOverview({ cwd, search });
      assert.deepEqual(result.commits.map((item) => item.hash),
        search === "[" ? [result.headOid, literalHash] : [literalHash]);
    }
    const author = await getGitOverview({ cwd, search: "casey [ops]" });
    assert.deepEqual(author.commits.map((item) => item.subject), ["deploy"]);
    const byHash = await getGitOverview({ cwd, search: literalHash.slice(0, 10) });
    assert.deepEqual(byHash.commits.map((item) => item.hash), [literalHash]);
    assert.equal((await getGitOverview({ cwd, search: literalHash, skip: 1 })).commits.length, 0);
  });

  it("paginates the deduplicated message and author matches by author time", async (t) => {
    const cwd = createEmptyFixtureRepo(t);
    for (let i = 0; i < 12; i += 1) {
      const author = i % 3 === 0 ? "Needle Author" : "Test Author";
      const message = i % 3 === 0 && i % 2 ? "entry" : "needle entry";
      const date = new Date(Date.UTC(2025, 0, 12 - i)).toISOString();
      git(cwd, ["commit", "--allow-empty", "--author", `${author} <test@example.com>`, "-m", `${message} ${i}`],
        { GIT_AUTHOR_DATE: date });
    }
    const params = { cwd, search: "needle", limit: 10 };
    const first = await getGitOverview(params);
    const last = await getGitOverview({ ...params, skip: 10 });
    assert.equal(first.hasMore, true);
    assert.equal(last.hasMore, false);
    assert.deepEqual([...first.commits, ...last.commits].map(({ subject }) => Number(subject.split(" ").at(-1))),
      Array.from({ length: 12 }, (_, i) => i));
  });

  it("preserves empty-repository search and reports invalid Git revisions", async (t) => {
    const cwd = createEmptyFixtureRepo(t);
    for (const branch of ["all", "HEAD"]) {
      assert.deepEqual((await getGitOverview({ cwd, branch, search: "[" })).commits, []);
    }
    git(cwd, ["commit", "--allow-empty", "-m", "initial"]);
    await assert.rejects(getGitOverview({ cwd, branch: "missing-branch", search: "initial" }),
      { code: "GIT_FAILED" });
  });

  it("renders every SVG lane with the stepped lane widths", (t) => {
    initViewDom(t);

    for (const [count, laneWidth] of [[8, 14], [13, 11], [18, 9]]) {
      const parents = Array.from({ length: count }, (_, i) => `parent${i}`);
      const layout = computeGraphLayout([
        { hash: "merge", parents, refs: [] },
        ...parents.map((hash) => ({ hash, parents: [], refs: [] })),
      ]);
      assert.equal(layout.maxLanes, count);
      const row = layout.rows.at(-1);
      const [svg] = createGraphSvgCell(row, layout.maxLanes).children;
      const width = count * laneWidth + 10;
      assert.equal(svg.attrs.viewBox, `0 0 ${width} 26`);
      const dot = svg.children.find(({ tag }) => tag === "circle");
      assert.equal(Number(dot.attrs.cx), 9 + (count - 1) * laneWidth);
      assert.ok(Number(dot.attrs.cx) + Number(dot.attrs.r) <= width);
    }
  });

  it("refreshes the selected working diff and closes it when the change disappears", async (t) => {
    const ui = await mountFixtureView(t);
    ui.get(".cxgg-view-changes").click();
    ui.get(".cxgg-file-row").click();
    await tick();
    assert.match(ui.get(".cxgg-diff-box").textContent, /before refresh/);

    ui.data.changes = { ...worktree, staged: [{ ...stagedFile, oldPath: "updated-old.txt" }] };
    ui.diffLine = "after refresh";
    ui.view.refresh();
    await tick();
    assert.match(ui.get(".cxgg-diff-box").textContent, /after refresh/);
    assert.equal(ui.calls.at(-1).params.oldPath, "updated-old.txt");
    assert.match(ui.get(".cxgg-diff-head").textContent, /updated-old\.txt → new\.txt.*\+1-1/);

    ui.data.changes = { ...worktree, staged: [] };
    ui.view.refresh();
    await tick();
    assert.equal(ui.get(".cxgg-detail-pane").hidden, true);
    assert.equal(ui.get(".cxgg-diff-box").textContent, "");
  });

  it("keeps loaded rows and the open detail when loading more fails, then retries", async (t) => {
    const first = commit("a");
    const ui = await mountFixtureView(t, { commits: [first], hasMore: true });
    const row = ui.get("[data-hash]");
    row.click();
    await tick();
    ui.pageError = true;
    ui.get(".cxgg-load-more").querySelector("button").click();
    await tick();
    const footer = ui.get(".cxgg-load-more");
    assert.equal(ui.get("[data-hash]"), row);
    assert.equal(ui.get(".cxgg-detail-pane").hidden, false);
    assert.match(footer.textContent, /page unavailable/);
    assert.equal(footer.querySelector("button").textContent, "Retry");
    ui.pageError = false;
    ui.data = { ...ui.data, commits: [commit("b")], hasMore: false };
    footer.querySelector("button").click();
    await tick();
    assert.deepEqual(ui.findAll("[data-hash]").map((item) => item.attrs["data-hash"][0]), ["a", "b"]);
    assert.equal(ui.get(".cxgg-load-more"), null);
  });

  it("renders uncommitted changes above HEAD and opens the first worktree file", async (t) => {
    const changes = { ...worktree, untracked: [{ section: "untracked", path: "new", status: "?" }] };
    const ui = await mountFixtureView(t, { commits: [commit("a", [], [{ type: "head", name: "main", isHead: true }])],
      changes });
    const node = ui.get(".cxgg-uncommitted-row");
    assert.equal(ui.get(".cxgg-list-pane").children[0], node);
    assert.match(node.textContent, /Uncommitted Changes \(2\).*Staged 1.*Untracked 1/);
    assert.doesNotMatch(node.textContent, /Unstaged/);
    const svg = node.querySelector("svg");
    const headGraph = ui.get("[data-hash]").querySelector("svg");
    assert.equal(svg.attrs.width, headGraph.attrs.width);
    assert.equal(svg.querySelector("circle").attrs["stroke-dasharray"], "2.2 1.6");
    assert.equal(svg.querySelector("path").attrs.d, "M 9 13 L 9 26");
    assert.equal(headGraph.querySelector("path").attrs.d, "M 9 0 L 9 13");
    node.click();
    await tick();
    assert.equal(ui.get(".cxgg-file-row-selected").title, "old.txt → new.txt");
    assert.equal(ui.calls.at(-1).method, "git.workingDiff");
    assert.equal(ui.calls.at(-1).params.file, "new.txt");
  });

  it("moves between visible rows with arrow keys, and Escape closes the detail then the panel", async (t) => {
    const changes = { ...worktree, untracked: [{ section: "untracked", path: "next.txt", status: "?" }] };
    const ui = await mountFixtureView(t, { commits: [commit("a"), commit("b")], changes });
    assert.equal(ui.root.attrs.tabindex, "-1");
    ui.press("ArrowDown", ui.get("[data-cxgg-search]"));
    assert.equal(ui.get(".cxgg-commit-row-selected"), null);
    for (const [key, id] of [["ArrowDown", "a"], ["ArrowDown", "b"], ["ArrowUp", "a"]]) {
      ui.press(key);
      const selected = ui.get(".cxgg-commit-row-selected");
      assert.equal(selected.attrs["data-hash"], id.repeat(40));
      assert.deepEqual(selected.scrolled, { block: "nearest" });
    }
    ui.get(".cxgg-view-changes").click();
    ui.press("ArrowDown");
    ui.press("ArrowDown");
    assert.equal(ui.get(".cxgg-file-row-selected").title, "next.txt");
    ui.press("ArrowUp");
    assert.equal(ui.get(".cxgg-file-row-selected").title, "old.txt → new.txt");
    ui.press("Escape");
    assert.equal(ui.get(".cxgg-detail-pane").hidden, true);
    assert.equal(ui.closes, 0);
    ui.press("Escape");
    assert.equal(ui.closes, 1);
    await tick();
  });

  it("leaves arrow keys on ordinary controls and uses native Enter on the uncommitted row", async (t) => {
    const ui = await mountFixtureView(t, { commits: [commit("a"), commit("b")] });
    const virtual = ui.get(".cxgg-uncommitted-row");
    assert.equal(ui.get("[data-cxgg-search]").placeholder, "Search message, author, or hash...");
    assert.equal(virtual.tabIndex, 0);
    for (const control of [ui.get(".cxgg-btn-icon"), new ViewNode("a"), ui.get(".cxgg-select")]) {
      assert.equal(ui.press("ArrowDown", control).defaultPrevented, false);
      assert.equal(ui.get(".cxgg-commit-row-selected"), null);
    }
    ui.press("ArrowDown");
    const first = ui.get(".cxgg-commit-row-selected");
    await tick();
    const before = ui.calls.length;
    ui.press("ArrowUp", first);
    assert.equal(document.activeElement, virtual);
    assert.equal(ui.get(".cxgg-commit-row-selected"), first);
    assert.equal(ui.calls.length, before);
    ui.press("ArrowDown", virtual);
    assert.equal(document.activeElement, first);
    assert.equal(ui.get(".cxgg-commit-row-selected"), first);
    assert.equal(ui.calls.length, before);
    ui.press("ArrowUp", first);
    ui.press("Enter", virtual);
    await tick();
    assert.equal(ui.get(".cxgg-file-row-selected").title, "old.txt → new.txt");
    assert.equal(ui.calls.at(-1).method, "git.workingDiff");
  });

  it("batches right-sidebar changes and preserves the graph during a split remount", async (t) => {
    const { observers, frames, add, deliver, flush } = initWebDom(t);
    const sessionWrapper = add(document.body);
    const panel = add(sessionWrapper, ["data-sidebar-right-panel", "data-sidebar-right-open"]);
    const pane = add(panel, ["data-dockkit-pane", "data-dockkit-pane-active"]);
    const strip = add(pane, ["data-dockkit-strip"]);
    const host = add(pane);
    const guide = add(host, ["data-sidebar-right-guide"]);
    const chat = add(document.body);
    const item = commit("a");
    let overviews = 0;
    let finishDetail;
    const dispose = await activateWeb({
      signal: new AbortController().signal,
      session: { getActive: () => ({ cwd: ROOT }), onChange: () => () => {} },
      backend: { async invoke(method) {
        if (method === "git.overview") {
          overviews += 1;
          return { branch: "main", commits: [item], branches: [], changes: worktree };
        }
        if (method === "git.commit") return new Promise((resolve) => { finishDetail = resolve; });
      } },
    });
    const observer = observers.find(({ target }) => target === document.body);
    try {
      assert.deepEqual(observer.options.attributeFilter,
        ["hidden", "aria-hidden", "data-sidebar-right-open", "data-dockkit-pane-active"]);
      deliver(chat, [new ViewNode("#text")]);
      assert.equal(frames.size, 0);
      window.emit("keydown", { ctrlKey: true, altKey: true, code: "KeyG" });
      await tick();
      const overlay = host.querySelector("[data-cx-git-graph-overlay]");
      overlay.querySelector("[data-hash]").click();
      deliver(overlay, [new ViewNode("div")]);
      assert.equal(frames.size, 0);

      strip.remove();
      host.remove();
      deliver(pane, [], [strip, host]);
      deliver(pane, [], [], "attributes");
      assert.equal(frames.size, 1);
      flush();
      assert.equal(overlay.querySelector(".cxgg-root").isConnected, false);
      finishDetail({ ...item, files: [], subject: "Retained detail" });
      await tick();

      const nextStrip = add(pane, ["data-dockkit-strip"]);
      const nextHost = add(pane);
      nextHost.appendChild(guide);
      deliver(pane, [nextStrip, nextHost]);
      flush();
      assert.equal(nextHost.querySelector("[data-cx-git-graph-overlay]"), overlay);
      assert.equal(nextStrip.querySelector("[data-cx-git-graph-tab-btn]").attrs["aria-pressed"], "true");
      assert.equal(overlay.querySelector(".cxgg-commit-card-subject").textContent, "Retained detail");
      assert.equal(overviews, 1);

      const language = observers.find(({ target }) => target === document.documentElement);
      assert.deepEqual(language.options.attributeFilter, ["lang"]);
      document.documentElement.lang = "zh-CN";
      language.callback();
      assert.equal(guide.querySelector(".cxgg-guide-title"), null);
      assert.equal(nextStrip.querySelector("[data-cx-git-graph-tab-btn]").title, "Git 筷子 (Ctrl+Alt+G)");
      assert.equal(overlay.querySelector("[data-cxgg-search]").placeholder, "搜索提交信息、作者或 Hash...");

      sessionWrapper.setAttribute("hidden", "");
      deliver(sessionWrapper, [], [], "attributes");
      flush();
      assert.equal(nextHost.querySelector("[data-cx-git-graph-overlay]"), null);
      sessionWrapper.remove();
      deliver(document.body, [], [sessionWrapper]);
      assert.equal(frames.size, 1);
    } finally {
      dispose();
    }
    assert.equal(frames.size, 0);
    assert.ok(observers.every((item) => item.disconnected));
  });

  it("mounts the Composer Git pill, opens ten recent commits and routes to the right sidebar", async (t) => {
    const { observers, add, deliver, flush } = initWebDom(t);
    const app = add(document.body);
    app.setAttribute("data-cx-region", "app");
    const embedded = add(app);
    embedded.setAttribute("data-cx-region", "composer-dock");
    const conversation = add(app);
    conversation.setAttribute("data-cx-region", "conversation");
    let dock = add(conversation);
    dock.setAttribute("data-cx-region", "composer-dock");
    const quota = add(dock, ["data-test-quota"]);
    const expand = add(app, ["data-sidebar-right-expand"], "button");
    const items = [..."abcdef012345"].map((id) => commit(id, [], [{ type: "local", name: "dev" }]));
    const mounts = [];
    const calls = [];
    let onSession;
    let host;
    let stopped = false;
    let expandClicks = 0;
    let graphCwd = ROOT;
    expand.addEventListener("click", () => { expandClicks += 1; });
    const dispose = await activateWeb({
      signal: new AbortController().signal,
      session: {
        getActive: () => ({ cwd: ROOT, id: "main" }),
        onChange(listener) { onSession = listener; return () => { stopped = true; }; },
      },
      dom: { mount(region, position) {
        mounts.push([region, position]);
        const container = new ViewNode("div");
        dock.insertBefore(container, dock.children[0] || null);
        return { container, dispose: () => container.remove() };
      } },
      backend: { async invoke(method, params) {
        calls.push({ method, params });
        if (method === "git.overview") {
          if (params.cwd === "non-repo") return { ok: false, code: "NOT_A_GIT_REPO" };
          return { repoRoot: graphCwd, repoName: "example", branch: "dev", ahead: 6, behind: 1,
            changes: worktree, commits: items, branches: [] };
        }
        if (method === "git.commit") {
          return { ...items.find((item) => item.hash === params.hash), files: [] };
        }
      } },
    });
    const get = (selector) => document.querySelector(selector);
    const clickOutside = () => document.body.emit("click", { target: app });
    const panelSelector = ".cxgg-dock-panel";
    const pillSelector = ".cxgg-dock-pill";
    try {
      await tick();
      const pill = get(pillSelector);
      assert.ok(pill);
      assert.deepEqual(mounts, [["composer-dock", "prepend"]]);
      assert.equal(dock.children[0], pill.parentElement);
      assert.equal(dock.children[1], quota);
      assert.equal(embedded.children.length, 0);
      assert.equal(pill.textContent, "dev*1↓6↑");
      assert.deepEqual(calls.find((call) => call.method === "git.overview").params, { cwd: ROOT, limit: 10 });

      const priorDock = dock;
      dock = add(conversation);
      dock.setAttribute("data-cx-region", "composer-dock");
      priorDock.remove();
      deliver(conversation, [dock], [priorDock]);
      flush();
      assert.equal(dock.querySelector(pillSelector), pill);
      assert.equal(mounts.length, 2);
      pill.click();
      assert.equal(get(panelSelector).querySelectorAll(".cxgg-dock-commit").length, 10);
      assert.equal(get(panelSelector).querySelector(".cxgg-dock-commit code"), null);
      assert.equal(pill.attrs["aria-expanded"], "true");
      clickOutside();
      assert.equal(get(panelSelector), null);
      pill.click();
      assert.equal(window.emit("keydown", { key: "Escape" }).defaultPrevented, true);
      assert.equal(get(panelSelector), null);
      assert.equal(document.activeElement, pill);
      pill.click();
      pill.click();
      assert.equal(get(panelSelector), null);

      pill.click();
      get(".cxgg-dock-open-graph").click();
      assert.equal(get(panelSelector), null);
      assert.equal(expandClicks, 1);
      flush();
      assert.equal(get("[data-cx-git-graph-overlay]"), null);
      const side = add(app, ["data-sidebar-right-panel", "data-sidebar-right-open"]);
      const pane = add(side, ["data-dockkit-pane", "data-dockkit-pane-active"]);
      add(pane, ["data-dockkit-strip"]);
      host = add(pane);
      deliver(app, [side]);
      flush();
      await tick();
      assert.ok(host.querySelector("[data-cx-git-graph-overlay]"));

      pill.click();
      get(panelSelector).querySelectorAll(".cxgg-dock-commit")[4].click();
      await tick();
      assert.equal(get(panelSelector), null);
      assert.equal(host.querySelector(".cxgg-commit-row-selected").attrs["data-hash"], items[4].hash);
      assert.equal(host.querySelector(".cxgg-commit-card-subject").textContent, items[4].subject);

      onSession({ id: "remote", cwd: ROOT, isRemote: true });
      assert.equal(pill.parentElement.hidden, true);
      onSession({ id: "empty", cwd: null });
      assert.equal(pill.parentElement.hidden, true);
      graphCwd = "non-repo";
      onSession({ id: "other", cwd: "non-repo" });
      await tick();
      assert.equal(pill.parentElement.hidden, true);
      graphCwd = ROOT;
      onSession({ id: "main", cwd: ROOT });
      await tick();
      assert.equal(pill.parentElement.hidden, false);
      document.visibilityState = "visible";
      const before = calls.length;
      document.body.emit("visibilitychange");
      window.emit("focus");
      await tick();
      assert.deepEqual(calls.slice(before), [{ method: "git.overview", params: { cwd: ROOT, limit: 10 } }]);
      pill.click();
    } finally {
      dispose();
    }
    assert.equal(get(pillSelector), null);
    assert.equal(get(panelSelector), null);
    assert.equal(host.querySelector("[data-cx-git-graph-overlay]"), null);
    assert.equal(document.body.listeners.visibilitychange, undefined);
    assert.equal(window.listeners.focus, undefined);
    assert.equal(window.listeners.resize, undefined);
    assert.equal(window.listeners.scroll, undefined);
    assert.ok(stopped && observers.every((item) => item.disconnected));
  });

  it("returns through parent history, preserving an off-list commit until a new search", async (t) => {
    const parent = commit("b", ["c".repeat(40)]);
    const child = commit("a", [parent.hash]);
    const ui = await mountFixtureView(t, { commits: [child, parent] });
    const [childRow, parentRow] = ui.findAll("[data-hash]");
    childRow.click();
    await tick();
    ui.get(".cxgg-parent-link").click();
    await tick();
    assert.equal(ui.get(".cxgg-commit-row-selected"), parentRow);
    ui.get(".cxgg-parent-link").click();
    await tick();
    assert.equal(ui.get(".cxgg-commit-row-selected"), null);
    assert.equal(ui.get(".cxgg-detail-back").hidden, false);
    ui.view.refresh();
    await tick();
    assert.equal(ui.get(".cxgg-detail-pane").hidden, false);
    ui.get(".cxgg-detail-back").click();
    await tick();
    assert.equal(ui.get(".cxgg-commit-row-selected").attrs["data-hash"], parent.hash);
    ui.get(".cxgg-detail-back").click();
    await tick();
    assert.equal(ui.get(".cxgg-commit-row-selected").attrs["data-hash"], child.hash);
    assert.equal(ui.get(".cxgg-detail-back").hidden, true);

    ui.get(".cxgg-parent-link").click();
    await tick();
    ui.get(".cxgg-parent-link").click();
    await tick();
    const search = ui.get("[data-cxgg-search]");
    search.value = "filtered";
    search.emit("input");
    await tick();
    assert.equal(ui.get(".cxgg-detail-pane").hidden, true);
    assert.equal(ui.get(".cxgg-uncommitted-row"), null);
  });

  it("retains an in-list commit across branch updates and clears it when filtered out", async (t) => {
    const first = commit("a");
    const second = commit("b");
    const ui = await mountFixtureView(t, { commits: [first, second] });
    ui.data.branches = [{ name: "main", current: true }, { name: "topic" }];
    ui.view.refresh();
    await tick();
    ui.get("[data-hash]").click();
    await tick();
    ui.get('[data-cxgg-ref="main"]').click();
    await tick();
    assert.equal(ui.get(".cxgg-commit-row-selected").attrs["data-hash"], first.hash);
    ui.data.commits = [second];
    ui.get('[data-cxgg-ref="topic"]').click();
    await tick();
    assert.equal(ui.get(".cxgg-commit-row-selected"), null);
    assert.equal(ui.get(".cxgg-detail-pane").hidden, true);
  });

  it("filters branch folders and clears active repository history filters", async (t) => {
    const ui = await mountFixtureView(t);
    ui.data.branches = [{ name: "main", current: true }, { name: "fix/alpha" }, { name: "fix/beta" }];
    ui.view.refresh();
    await tick();
    const sidebar = ui.get(".cxgg-sidebar");
    assert.match(sidebar.querySelector(".cxgg-nav-folder").textContent, /fix/);
    const filter = sidebar.querySelector(".cxgg-sidebar-filter");
    filter.value = "ALPHA";
    filter.emit("input");
    const alpha = ui.get('[data-cxgg-ref="fix/alpha"]');
    assert.equal(ui.get('[data-cxgg-ref="fix/beta"]'), null);
    alpha.click();
    await tick();
    assert.equal(ui.calls.at(-1).params.branch, "fix/alpha");
    assert.match(ui.get(".cxgg-filter-status").textContent, /fix\/alpha/);
    ui.get(".cxgg-clear-filter").click();
    await tick();
    assert.equal(ui.calls.at(-1).params.branch, "all");
    assert.equal(ui.calls.at(-1).params.search, "");
  });

  it("pins, combines and hides branch refs with repo-scoped preferences", async (t) => {
    const storage = new Map();
    const ui = await mountFixtureView(t, { storage });
    ui.data.repoRoot = ROOT;
    ui.data.branches = [
      { name: "dev", ref: "refs/heads/dev", current: true },
      { name: "fix/task", ref: "refs/heads/fix/task" },
      { name: "origin/dev", ref: "refs/remotes/origin/dev", remote: true },
    ];
    ui.view.refresh();
    await tick();
    const dev = "refs/heads/dev";
    const fix = "refs/heads/fix/task";
    const remote = "refs/remotes/origin/dev";
    const action = (ref, kind) => ui.get(`[data-cxgg-branch="${ref}"]`).querySelector(`.cxgg-branch-${kind}`);
    const prefs = () => JSON.parse(storage.get("cxgg.branchPrefs"))[ROOT];
    action(fix, "pin").click();
    assert.deepEqual(prefs().pinned, [fix]);
    assert.equal(ui.get(".cxgg-nav").querySelector("[data-cxgg-branch]").attrs["data-cxgg-branch"], fix);
    assert.equal(action(fix, "pin").attrs["aria-pressed"], "true");
    ui.get(`[data-cxgg-ref="${dev}"]`).click();
    await tick();
    assert.equal(ui.calls.at(-1).params.branch, dev);
    action(remote, "filter").click();
    await tick();
    assert.deepEqual(ui.calls.at(-1).params.branches, [dev, remote]);
    assert.match(ui.get(".cxgg-filter-status").textContent, /Filtered by: 'dev', 'origin\/dev'/);
    action(dev, "filter").click();
    await tick();
    assert.deepEqual(ui.calls.at(-1).params.branches, [remote]);
    ui.get(".cxgg-clear-filter").click();
    await tick();
    action(remote, "hide").click();
    await tick();
    assert.deepEqual(prefs().hidden, [remote]);
    assert.deepEqual(ui.calls.at(-1).params.hiddenBranches, [remote]);
    assert.equal(action(remote, "hide").attrs["aria-pressed"], "true");
    assert.match(ui.get(".cxgg-filter-status").textContent, /Hidden: 1/);
    action(remote, "hide").click();
    await tick();
    assert.deepEqual(prefs().hidden, []);
    assert.equal(action(remote, "hide").attrs["aria-pressed"], "false");
    action(remote, "hide").click();
    await tick();

    const other = resolve(ROOT, "another-repository");
    ui.data = { ...ui.data, repoRoot: other };
    ui.view.setSession({ cwd: other });
    await tick();
    assert.equal(action(fix, "pin").attrs["aria-pressed"], "false");
    assert.equal(action(remote, "hide").attrs["aria-pressed"], "false");
    ui.data = { ...ui.data, repoRoot: ROOT };
    ui.view.setSession({ cwd: resolve(ROOT, "src") });
    await tick();
    assert.equal(action(fix, "pin").attrs["aria-pressed"], "true");
    assert.equal(action(remote, "hide").attrs["aria-pressed"], "true");
    assert.equal(ui.calls.at(-1).params.cwd, ROOT);
    assert.deepEqual(ui.calls.at(-1).params.hiddenBranches, [remote]);
    ui.get(".cxgg-clear-filter").click();
    await tick();
    action(fix, "pin").click();
    assert.deepEqual(prefs(), { pinned: [], hidden: [] });
  });

  it("renders a filterable Submodules tree and opens only initialized entries", async (t) => {
    const ui = await mountFixtureView(t);
    const fullPath = resolve(ROOT, "assets/script/protos");
    ui.data.submodules = [
      { name: "schemas", path: "assets/script/protos", fullPath, state: "modified" },
      { name: "optional", path: "assets/optional", fullPath: resolve(ROOT, "assets/optional"), state: "uninitialized" },
    ];
    ui.view.refresh();
    await tick();
    assert.match(ui.get(".cxgg-nav").textContent, /Submodules.*assets.*script.*protos.*Modified/);
    const pending = ui.get('[data-cxgg-submodule="assets/optional"]');
    assert.equal(pending.attrs["aria-disabled"], "true");
    assert.match(pending.title, /Uninitialized/);
    const calls = ui.calls.length;
    pending.click();
    assert.equal(ui.calls.length, calls);
    const filter = ui.get(".cxgg-sidebar-filter");
    filter.value = "schemas";
    filter.emit("input");
    assert.equal(ui.get('[data-cxgg-submodule="assets/optional"]'), null);
    ui.get('[data-cxgg-submodule="assets/script/protos"]').click();
    await tick();
    assert.equal(ui.calls.at(-1).params.cwd, fullPath);
  });

  it("opens commit diffs inline and expands or collapses every changed file", async (t) => {
    const ui = await mountFixtureView(t);
    ui.files = [
      { ...stagedFile, additions: 1, deletions: 1 },
      { path: "src/second.txt", status: "M", additions: 1, deletions: 1 },
    ];
    ui.get("[data-hash]").click();
    await tick();
    const [first, second] = ui.findAll(".cxgg-inline-diff");
    assert.match(first.textContent, /old\.txt → new\.txt/);
    assert.equal(second.hidden, true);
    const rows = ui.get(".cxgg-files-box").querySelectorAll(".cxgg-file-row");
    rows[1].click();
    await tick();
    assert.match(second.textContent, /src\/second\.txt/);
    assert.equal(ui.get(".cxgg-expand-all").textContent, "Collapse All");
    ui.get(".cxgg-expand-all").click();
    assert.ok(ui.findAll(".cxgg-inline-diff").every((slot) => slot.hidden));
    ui.get(".cxgg-expand-all").click();
    await tick();
    assert.ok(ui.findAll(".cxgg-inline-diff").every((slot) => !slot.hidden && slot.querySelector(".cxgg-diff-table")));
  });

  it("computes multi-lane graph layout and parses unified diff", () => {
    const layout = computeGraphLayout([
      { hash: "m1", parents: ["c2", "f1"], refs: [{ type: "head", name: "main", isHead: true }] },
      { hash: "f1", parents: ["c1"], refs: [] },
      { hash: "c2", parents: ["c1"], refs: [] },
      { hash: "c1", parents: [], refs: [] },
    ]);
    assert.equal(layout.rows.length, 4);
    assert.ok(layout.maxLanes >= 2);
    assert.equal(layout.rows[0].isMerge, true);

    const parsed = parseUnifiedDiff(
      "diff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -1,1 +1,2 @@\n-old\n+new1\n+new2\n",
    );
    assert.equal(parsed.isEmpty, false);
    assert.equal(parsed.files[0].rows.length, 4);
  });

  it("returns structured errors instead of throwing and auto-discovers child repos", async (t) => {
    const parentDir = mkdtempSync(join(tmpdir(), "cxgg-multi-root-"));
    const emptyDir = mkdtempSync(join(tmpdir(), "cxgg-empty-dir-"));
    const dataDir = mkdtempSync(join(tmpdir(), "cxgg-multi-data-"));
    t.after(() => {
      rmSync(parentDir, { recursive: true, force: true });
      rmSync(emptyDir, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    });

    const repoA = join(parentDir, "repo-alpha");
    const repoB = join(parentDir, "repo-beta");
    git(parentDir, ["init", "-b", "main", repoA]);
    git(repoA, ["config", "user.name", "Tester"]);
    git(repoA, ["config", "user.email", "t@example.com"]);
    git(repoA, ["config", "core.autocrlf", "false"]);
    writeFileSync(join(repoA, "a.txt"), "alpha\n", "utf8");
    git(repoA, ["add", "a.txt"]);
    git(repoA, ["commit", "-m", "init alpha"]);

    git(parentDir, ["init", "-b", "main", repoB]);
    git(repoB, ["config", "user.name", "Tester"]);
    git(repoB, ["config", "user.email", "t@example.com"]);
    git(repoB, ["config", "core.autocrlf", "false"]);
    writeFileSync(join(repoB, "b.txt"), "beta\n", "utf8");
    git(repoB, ["add", "b.txt"]);
    git(repoB, ["commit", "-m", "init beta"]);

    const handlers = new Map();
    const dispose = await activate({
      extensionId: "git-graph",
      extensionDir: ROOT,
      dataDir,
      handle(method, fn) {
        handlers.set(method, fn);
      },
    });
    t.after(() => dispose?.());

    // Non-Git directory returns structured error (never throws to Host IPC)
    const errRes = await handlers.get("git.overview")({ cwd: emptyDir });
    assert.equal(errRes.ok, false);
    assert.equal(errRes.code, "NOT_A_GIT_REPO");

    // Multi-repo parent directory auto-discovers child repos and opens the first one
    const multiRes = await handlers.get("git.overview")({ cwd: parentDir });
    assert.equal(multiRes.repoName, "repo-alpha");
    assert.equal(multiRes.discoveredRepos.length, 2);
    assert.deepEqual(
      multiRes.discoveredRepos.map((r) => r.name),
      ["repo-alpha", "repo-beta"],
    );
  });

  it("parses porcelain v2 status, batches commit diffs, and caps large untracked reads", async (t) => {
    const v2 = parsePorcelainStatusV2Z(
      "# branch.oid 1234567\0# branch.head main\0# branch.upstream origin/main\0# branch.ab +2 -1\0" +
        "1 M. N... 100644 100644 100644 aaa bbb dir with space/a.txt\0" +
        "2 R. N... 100644 100644 100644 aaa bbb R100 new name.txt\0old name.txt\0" +
        "? untracked file.txt\0",
    );
    assert.equal(v2.currentBranch, "main");
    assert.equal(v2.ahead, 2);
    assert.equal(v2.behind, 1);
    assert.equal(v2.changes.staged.length, 2);
    assert.equal(v2.changes.staged[0].path, "dir with space/a.txt");
    assert.equal(v2.changes.staged[1].oldPath, "old name.txt");
    assert.equal(v2.changes.untracked[0].path, "untracked file.txt");

    const cwd = createEmptyFixtureRepo(t);
    t.after(() => disposeBackendCaches());
    writeFileSync(join(cwd, "a.txt"), "alpha\n", "utf8");
    writeFileSync(join(cwd, "b.txt"), "beta\n", "utf8");
    git(cwd, ["add", "a.txt", "b.txt"]);
    git(cwd, ["commit", "-m", "feat: add two files"]);
    const hash = git(cwd, ["rev-parse", "HEAD"]).trim();

    const batch = await getCommitFileDiffs({ cwd, hash, files: [{ path: "a.txt" }, { path: "b.txt" }] });
    assert.match(batch.diffs["a.txt"].diff, /\+alpha/);
    assert.match(batch.diffs["b.txt"].diff, /\+beta/);

    writeFileSync(join(cwd, "large.txt"), "x".repeat(300 * 1024), "utf8");
    const large = await getWorkingTreeDiff({ cwd, file: "large.txt", section: "untracked" });
    assert.equal(large.truncated, true);
    assert.ok(Buffer.byteLength(large.diff, "utf8") < 270 * 1024);
  });

  it("handles diff.noprefix, tricky paths, log.diffMerges=off, body \\x1e, and broken .git", async (t) => {
    const cwd = createFixtureRepo(t);
    t.after(() => disposeBackendCaches());

    // log.diffMerges=off must still return merge commit files and diffs against first parent
    git(cwd, ["config", "log.diffMerges", "off"]);
    const mergeHash = git(cwd, ["rev-parse", "HEAD"]).trim();
    const mergeDetail = await getCommitDetails({ cwd, hash: mergeHash });
    assert.equal(mergeDetail.files.length, 1);
    assert.equal(mergeDetail.files[0].path, "feature.txt");

    // diff.noprefix=true + tricky "dir b/a.txt" path + commit body containing \x1e
    git(cwd, ["config", "diff.noprefix", "true"]);
    const trickyDir = join(cwd, "dir b");
    execFileSync("node", ["-e", `require("node:fs").mkdirSync(${JSON.stringify(trickyDir)}, { recursive: true })`]);
    writeFileSync(join(trickyDir, "a.txt"), "tricky line\n", "utf8");
    writeFileSync(join(cwd, "plain.txt"), "plain line\n", "utf8");
    git(cwd, ["add", "dir b/a.txt", "plain.txt"]);
    git(cwd, ["commit", "-m", "feat: tricky paths", "-m", "before\x1eafter"]);
    const trickyHash = git(cwd, ["rev-parse", "HEAD"]).trim();

    const trickyDetail = await getCommitDetails({ cwd, hash: trickyHash });
    assert.equal(trickyDetail.body, "before\x1eafter");
    assert.ok(trickyDetail.files.some((f) => f.path === "dir b/a.txt"));

    const batch = await getCommitFileDiffs({
      cwd,
      hash: trickyHash,
      files: [{ path: "dir b/a.txt" }, { path: "plain.txt" }],
    });
    assert.match(batch.diffs["dir b/a.txt"].diff, /\+tricky line/);
    assert.match(batch.diffs["plain.txt"].diff, /\+plain line/);

    // Incomplete .git (HEAD without objects) must not be treated as a valid Git repository
    const brokenDir = mkdtempSync(join(tmpdir(), "cxgg-broken-git-"));
    t.after(() => rmSync(brokenDir, { recursive: true, force: true }));
    execFileSync("node", ["-e", `require("node:fs").mkdirSync(${JSON.stringify(join(brokenDir, ".git"))}, { recursive: true })`]);
    writeFileSync(join(brokenDir, ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");
    await assert.rejects(() => getGitOverview({ cwd: brokenDir }), { code: "NOT_A_GIT_REPO" });
  });
});
