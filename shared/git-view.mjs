/**
 * Shared vanilla-DOM Git Graph view used by both `page` (Desktop & Web standalone page)
 * and `web` (Web right-sidebar overlay panel). Strict CSP compliant, zero external deps.
 */
import { GRAPH_PALETTE, computeGraphLayout } from "./graph-layout.mjs";
import { parseUnifiedDiff } from "./diff-parser.mjs";

const SVG_NS = "http://www.w3.org/2000/svg";
const LANE_COLORS = ["amber", "blue", "green", "purple", "red", "orange", "cyan", "pink"];
const CHANGE_SECTIONS = ["staged", "unstaged", "untracked"];
const GRAPH_ROW_HEIGHT = 26;
const GRAPH_MID = GRAPH_ROW_HEIGHT / 2;
const SIDEBAR_BREAKPOINT = 680;
const BRANCH_PREFS_KEY = "cxgg.branchPrefs";
const BRANCH_ACTION_PATHS = {
  pin: "M6 2h4l-.5 4 2 2v1H4.5V8l2-2L6 2Zm2 7v5",
  filter: "M2 3h12l-4.5 5v4l-3 1.5V8L2 3Z",
  hide: "M2 2l12 12M3.6 5C2.5 5.8 1.7 6.8 1 8c1.8 2.7 4.1 4 7 4 1.2 0 2.3-.3 3.3-.8M6.4 4.2c.5-.1 1-.2 1.6-.2 2.9 0 5.2 1.3 7 4-.5.8-1.1 1.5-1.8 2",
};

function readBranchPreferences() {
  const saved = localStorage.getItem(BRANCH_PREFS_KEY);
  if (!saved) return {};
  try {
    return JSON.parse(saved) ?? {};
  } catch (error) {
    if (error instanceof SyntaxError) return {};
    throw error;
  }
}

function branchPreferences(repoRoot, saved = readBranchPreferences()) {
  const entry = saved[repoRoot];
  return {
    pinned: Array.isArray(entry?.pinned) ? entry.pinned : [],
    hidden: Array.isArray(entry?.hidden) ? entry.hidden : [],
  };
}

export function el(tag, attrs, ...children) {
  const node = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === "className") node.className = v;
      else if (k === "text") node.textContent = String(v);
      else if (k === "style" && typeof v === "object") Object.assign(node.style, v);
      else if (k.startsWith("on") && typeof v === "function") {
        node.addEventListener(k.slice(2).toLowerCase(), v);
      } else if (v === true) node.setAttribute(k, "");
      else node.setAttribute(k, String(v));
    }
  }
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    if (typeof child === "string" || typeof child === "number") {
      node.appendChild(document.createTextNode(String(child)));
    } else {
      node.appendChild(child);
    }
  }
  return node;
}

export function svgEl(tag, attrs, ...children) {
  const node = document.createElementNS(SVG_NS, tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null) continue;
      node.setAttribute(k, String(v));
    }
  }
  for (const child of children) {
    if (child) node.appendChild(child);
  }
  return node;
}

export function createGitGraphIcon(size = 18) {
  return svgEl(
    "svg",
    {
      width: size,
      height: size,
      viewBox: "0 0 24 24",
      fill: "none",
      stroke: "currentColor",
      "stroke-width": "2",
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
      "aria-hidden": "true",
    },
    svgEl("circle", { cx: 6, cy: 5, r: 2.5 }),
    svgEl("circle", { cx: 18, cy: 8, r: 2.5 }),
    svgEl("circle", { cx: 6, cy: 19, r: 2.5 }),
    svgEl("path", { d: "M6 7.5v9" }),
    svgEl("path", { d: "M18 10.5c0 4.5-4.5 5-12 6" }),
  );
}

function createRepoFolderIcon(size = 15) {
  return svgEl(
    "svg",
    {
      width: size,
      height: size,
      viewBox: "0 0 24 24",
      fill: "none",
      stroke: "currentColor",
      "stroke-width": "2",
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
      "aria-hidden": "true",
    },
    svgEl("path", { d: "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" }),
  );
}

function createRefreshIcon(size = 14) {
  return svgEl(
    "svg",
    {
      width: size,
      height: size,
      viewBox: "0 0 24 24",
      fill: "none",
      stroke: "currentColor",
      "stroke-width": "2",
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
      "aria-hidden": "true",
    },
    svgEl("path", { d: "M21 12a9 9 0 1 1-2.64-6.36" }),
    svgEl("polyline", { points: "21 3 21 9 15 9" }),
  );
}

function graphLaneWidth(maxLanes) {
  if (maxLanes <= 8) return 14;
  return maxLanes <= 16 ? 11 : 9;
}

function graphWidth(maxLanes) {
  return maxLanes * graphLaneWidth(maxLanes) + 10;
}

function graphX(lane, maxLanes) {
  return 9 + lane * graphLaneWidth(maxLanes);
}

function createGraphCell(maxLanes) {
  const width = graphWidth(maxLanes);
  const svg = svgEl("svg", { width, height: GRAPH_ROW_HEIGHT, viewBox: `0 0 ${width} ${GRAPH_ROW_HEIGHT}`, "aria-hidden": "true" });
  return { svg, cell: el("span", { className: "cxgg-graph-cell" }, svg) };
}

const WORKING_GRAPH_STROKE = {
  stroke: "var(--cxgg-amber)", "stroke-width": "1.6", "stroke-dasharray": "2.2 1.6", fill: "none",
};

function createWorkingGraphCell(layout) {
  const { svg, cell } = createGraphCell(layout.maxLanes);
  const headLane = layout.rows.find((row) => row.isHead)?.lane ?? 0;
  const cx = graphX(headLane, layout.maxLanes);
  if (layout.rows[0]?.isHead) {
    svg.appendChild(svgEl("path", { d: `M ${cx} ${GRAPH_MID} L ${cx} ${GRAPH_ROW_HEIGHT}`, ...WORKING_GRAPH_STROKE }));
  }
  svg.appendChild(svgEl("circle", { cx, cy: GRAPH_MID, r: 3.8, ...WORKING_GRAPH_STROKE }));
  return cell;
}

export function createGraphSvgCell(row, maxLanes, connectWorking = false) {
  const rowHeight = GRAPH_ROW_HEIGHT;
  const midY = GRAPH_MID;
  const xFor = (lane) => graphX(lane, maxLanes);
  const colorFor = (c) => {
    const index = c % GRAPH_PALETTE.length;
    return `var(--cxgg-lane-${LANE_COLORS[index]}, var(--cxgg-${LANE_COLORS[index]}, ${GRAPH_PALETTE[index]}))`;
  };

  const { svg, cell } = createGraphCell(maxLanes);

  for (const p of row.passThrough) {
    const x = xFor(p.lane);
    svg.appendChild(
      svgEl("line", {
        x1: x,
        y1: 0,
        x2: x,
        y2: rowHeight,
        stroke: colorFor(p.color),
        "stroke-width": "1.8",
        "stroke-opacity": "0.78",
      }),
    );
  }

  for (const e of row.incoming) {
    const x1 = xFor(e.fromLane);
    const x2 = xFor(e.toLane);
    const d =
      x1 === x2
        ? `M ${x1} 0 L ${x2} ${midY}`
        : `M ${x1} 0 C ${x1} ${midY * 0.65}, ${x2} ${midY * 0.35}, ${x2} ${midY}`;
    svg.appendChild(
      svgEl("path", { d, fill: "none", stroke: colorFor(e.color), "stroke-width": "1.8" }),
    );
  }

  for (const e of row.outgoing) {
    const x1 = xFor(e.fromLane);
    const x2 = xFor(e.toLane);
    const d =
      x1 === x2
        ? `M ${x1} ${midY} L ${x2} ${rowHeight}`
        : `M ${x1} ${midY} C ${x1} ${midY + midY * 0.65}, ${x2} ${midY + midY * 0.35}, ${x2} ${rowHeight}`;
    svg.appendChild(
      svgEl("path", { d, fill: "none", stroke: colorFor(e.color), "stroke-width": "1.8" }),
    );
  }

  const cx = xFor(row.lane);
  const nodeColor = colorFor(row.color);
  if (connectWorking) {
    svg.appendChild(svgEl("path", { d: `M ${cx} 0 L ${cx} ${midY}`, ...WORKING_GRAPH_STROKE }));
  }

  if (row.isHead) {
    svg.appendChild(
      svgEl("circle", {
        cx,
        cy: midY,
        r: 6.2,
        fill: "none",
        stroke: nodeColor,
        "stroke-width": "1.4",
        "stroke-opacity": "0.6",
      }),
    );
  }

  svg.appendChild(
    svgEl("circle", {
      cx,
      cy: midY,
      r: row.isMerge ? 4 : 3.6,
      fill: row.isMerge ? "var(--cxgg-bg, Canvas)" : nodeColor,
      stroke: nodeColor,
      "stroke-width": row.isMerge ? "2" : "1.2",
    }),
  );

  return cell;
}

export function formatRelativeTime(tsSeconds, zh) {
  if (!tsSeconds) return "";
  const diff = Math.max(0, Math.floor(Date.now() / 1000) - tsSeconds);
  if (diff < 60) return zh ? "刚刚" : "now";
  if (diff < 3600) {
    const m = Math.floor(diff / 60);
    return zh ? `${m}分前` : `${m}m`;
  }
  if (diff < 86400) {
    const hr = Math.floor(diff / 3600);
    return zh ? `${hr}小时前` : `${hr}h`;
  }
  if (diff < 86400 * 30) {
    const d = Math.floor(diff / 86400);
    return zh ? `${d}天前` : `${d}d`;
  }
  if (diff < 86400 * 365) {
    const mo = Math.floor(diff / (86400 * 30));
    return zh ? `${mo}月前` : `${mo}mo`;
  }
  const y = Math.floor(diff / (86400 * 365));
  return zh ? `${y}年前` : `${y}y`;
}

const englishMonth = new Intl.DateTimeFormat("en", { month: "short" });
function formatCommitDate(seconds, zh) {
  if (!seconds) return "";
  const date = new Date(seconds * 1000);
  const clock = [date.getHours(), date.getMinutes()].map((value) => String(value).padStart(2, "0")).join(":");
  const day = date.getDate();
  return zh ? `${day} ${date.getMonth() + 1}月 ${clock}` : `${englishMonth.format(date)} ${day} ${clock}`;
}

function authorAvatar(name) {
  const label = String(name || "?");
  let hue = 0;
  for (const character of label) hue = (hue * 31 + character.codePointAt(0)) % 360;
  return el("span", {
    className: "cxgg-avatar",
    style: { backgroundColor: `hsl(${hue} 35% 32%)` },
    "aria-hidden": "true",
    text: [...label][0].toUpperCase(),
  });
}

function commitSubject(subject) {
  const parts = /^([\w-]+(?:\([^)]*\))?!?:)(.*)$/s.exec(subject);
  return parts
    ? el("span", { className: "cxgg-subject" }, el("strong", { text: parts[1] }), parts[2])
    : el("span", { className: "cxgg-subject", text: subject });
}

function formatFullDate(tsSeconds) {
  if (!tsSeconds) return "";
  try {
    return new Date(tsSeconds * 1000).toLocaleString();
  } catch {
    return "";
  }
}

function splitFilePath(filePath) {
  const normalized = String(filePath || "").replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/");
  if (idx === -1) return { name: normalized, dir: "" };
  return { name: normalized.slice(idx + 1), dir: normalized.slice(0, idx) };
}

function statusClass(status) {
  return `cxgg-status-code cxgg-st-${status === "?" ? "U" : status}`;
}

function filePathLabel(file) {
  return file.oldPath ? `${file.oldPath} → ${file.path}` : file.path;
}

function fileStats({ additions, deletions, binary }, showZero = false) {
  if (binary) return el("span", { className: "cxgg-stat-nums", text: "BIN" });
  return el("span", { className: "cxgg-stat-nums" },
    showZero || additions > 0 ? el("span", { className: "cxgg-stat-add", text: `+${additions}` }) : null,
    showZero || deletions > 0 ? el("span", { className: "cxgg-stat-del", text: `-${deletions}` }) : null,
  );
}

function diffStats(file, files, binary) {
  if (file.binary || binary || files.some((item) => item.binary)) return { binary: true };
  if (file.additions != null) return file;
  let additions = 0;
  let deletions = 0;
  for (const { rows } of files) {
    for (const { type } of rows) {
      if (type === "add") additions += 1;
      if (type === "del") deletions += 1;
    }
  }
  return { additions, deletions };
}

function buildDiffView({ diffText, truncated, loading, error, file, binary, zh }) {
  const box = document.createDocumentFragment();
  const parsed = parseUnifiedDiff(diffText);
  if (file) {
    const path = filePathLabel(file);
    const hasStats = file.binary || file.additions != null || (!loading && !error);
    const stats = hasStats ? fileStats(diffStats(file, parsed.files, binary), true) : null;
    box.appendChild(el("div", { className: "cxgg-diff-head" },
      el("span", { className: statusClass(file.status), text: file.status }),
      el("span", { className: "cxgg-diff-head-path", title: path, text: path }),
      stats,
    ));
  }
  if (loading) {
    box.appendChild(el("div", { className: "cxgg-empty", text: zh ? "正在加载 Diff..." : "Loading diff..." }));
    return box;
  }
  if (error) {
    box.appendChild(el("div", { className: "cxgg-error", text: error }));
    return box;
  }

  if (truncated) {
    box.appendChild(
      el("div", {
        className: "cxgg-notice",
        text: zh
          ? "Diff 超过 512 KiB，已截断显示前部内容。"
          : "Diff exceeds 512 KiB and was truncated.",
      }),
    );
  }
  if (parsed.isEmpty) {
    box.appendChild(el("div", {
      className: "cxgg-empty", text: zh ? "没有可展示的文本差异" : "No text diff available",
    }));
    return box;
  }

  for (const file of parsed.files) {
    const tbody = el("tbody");
    for (const row of file.rows) {
      const sign = row.type === "add" ? "+" : row.type === "del" ? "-" : row.type === "ctx" ? " " : "";
      tbody.appendChild(
        el(
          "tr",
          { className: `cxgg-diff-row-${row.type}` },
          el("td", { className: "cxgg-diff-ln", text: row.oldNum ?? "" }),
          el("td", { className: "cxgg-diff-ln", text: row.newNum ?? "" }),
          el("td", { className: "cxgg-diff-sign", text: sign }),
          el("td", { className: "cxgg-diff-code", text: row.text }),
        ),
      );
    }
    box.appendChild(el("table", { className: "cxgg-diff-table" }, tbody));
  }
  return box;
}

/**
 * Mount the interactive Git Graph UI into `container`.
 *
 * @param {HTMLElement} container
 * @param {object} options
 * @param {(method: string, params?: any) => Promise<any>} options.invoke
 * @param {() => string} options.getLocale
 * @param {AbortSignal} options.signal
 * @param {string | null} [options.initialCwd]
 * @param {boolean} [options.showRepoPicker]
 * @param {(() => void) | null} [options.onClose]
 */
export function mountGitGraphView(container, options) {
  const { invoke: rawInvoke, getLocale, signal, initialCwd = null, showRepoPicker = false, onClose = null } = options;
  const state = {
    cwd: initialCwd,
    isRemote: false,
    recentRepos: [],
    discoveredRepos: [],
    activeTab: "commits",
    branchFilter: "all",
    filterLabel: "",
    branchSelections: new Map(),
    searchQuery: "",
    loadedSearchQuery: "",
    overview: null,
    commits: [],
    hasMore: false,
    loading: false,
    loadingMore: false,
    loadMoreError: null,
    error: null,
    selectedCommitHash: null,
    revealedCommitHash: null,
    navStack: [],
    commitDetail: null,
    commitDetailLoading: false,
    commitDetailError: null,
    commitDiffs: new Map(),
    selectedStash: null,
    selectedChange: null,
    workingDiff: null,
    collapsedSections: {},
  };

  let overviewReqId = 0;
  let commitReqId = 0;
  let workingDiffReqId = 0;
  let searchTimer;
  let copyTimer;
  let disposed = false;
  const collapsedNav = new Set();
  const inlineRows = new Map();
  const listScroll = new Map();
  let detailPinned = false;
  let expandAllButton;

  const isZh = () => String(getLocale() || "").toLowerCase().startsWith("zh");
  async function invoke(method, params) {
    const res = await rawInvoke(method, params);
    if (res && typeof res === "object" && res.ok === false) {
      const zh = isZh();
      let msg = res.error || "Backend request failed";
      if (res.code === "NOT_A_GIT_REPO") {
        msg = zh
          ? "当前工作区目录不是 Git 仓库（且一级子目录中未发现 Git 仓库）。"
          : "Current workspace directory is not a Git repository (and no child Git repositories were found).";
      } else if (res.code === "MISSING_CWD") {
        msg = zh ? "未指定工作区目录路径。" : "No workspace directory specified.";
      } else if (res.code === "CWD_NOT_FOUND") {
        msg = zh ? `目录不存在：${state.cwd || ""}` : res.error;
      }
      const err = new Error(msg);
      err.code = res.code;
      throw err;
    }
    return res;
  }
  const commitsTabActive = () => state.activeTab === "commits";
  const isInactive = () => signal.aborted || disposed;
  const button = (className, onClick, ...children) =>
    el("button", { type: "button", className, onClick }, ...children);
  const empty = (text) => el("div", { className: "cxgg-empty", text });
  const errorBox = (text) => el("div", { className: "cxgg-error", text });

  const root = el("div", { className: "cxgg-root", tabindex: "-1", onKeydown: onKeyDown });
  const repoNameEl = el("span", { className: "cxgg-repo-name" });
  const subRepoSelect = el("select", {
    className: "cxgg-select",
    hidden: true,
    onChange: () => openRepository(subRepoSelect.value),
  });
  const branchPillEl = el("span", { className: "cxgg-branch-pill" });
  const aheadBehindEl = el("span", { className: "cxgg-ab" });
  const branchDetails = el("div", { className: "cxgg-branch-details" }, branchPillEl, aheadBehindEl);
  const filterStatus = el("span", { className: "cxgg-filter-status" });
  const clearFilter = button("cxgg-btn cxgg-clear-filter", () => {
    clearTimeout(searchTimer);
    searchEl.value = "";
    state.searchQuery = "";
    if (branchPreferences(state.cwd).hidden.length) updateBranchPreferences("hidden", () => []);
    setRefFilter("all", "");
  });
  const sidebarToggle = button("cxgg-btn cxgg-sidebar-toggle", toggleSidebar,
    svgEl("svg", { width: 15, height: 15, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", "aria-hidden": "true" },
      svgEl("rect", { x: "1.5", y: "3", width: "13", height: "10", rx: "1.5" }),
      svgEl("path", { d: "M6 3v10" }),
    ),
  );
  const refreshBtn = button("cxgg-btn cxgg-btn-icon", () => void loadOverview({ force: true }), createRefreshIcon(13));
  const repoRefresh = button("cxgg-btn cxgg-btn-icon", () => void loadOverview({ force: true }), createRefreshIcon(13));
  const closeBtn = onClose ? button("cxgg-btn", onClose) : null;
  const sidebar = el("aside", { className: "cxgg-sidebar" },
    el("div", { className: "cxgg-repo-bar" },
      el("div", { className: "cxgg-repo-meta" }, createRepoFolderIcon(15), repoNameEl, subRepoSelect), repoRefresh,
    ),
  );

  const pathInput = el("input", {
    type: "text",
    className: "cxgg-input",
    value: initialCwd || "",
    onKeydown: (event) => {
      if (event.key === "Enter" && !event.isComposing) openRepository(pathInput.value);
    },
  });
  const openBtn = button("cxgg-btn", () => openRepository(pathInput.value));
  const recentSelect = el("select", {
    className: "cxgg-select",
    onChange: () => openRepository(recentSelect.value),
  });
  if (showRepoPicker) {
    sidebar.appendChild(el("div", { className: "cxgg-repo-picker" },
      recentSelect, el("div", { className: "cxgg-filter-row" }, pathInput, openBtn),
    ));
  }

  const commitLabel = el("span");
  const changeLabel = el("span");
  const changeCount = el("span", { className: "cxgg-badge" });
  const commitsTab = button("cxgg-tab cxgg-view-commits", () => pickView("commits"), commitLabel);
  const changesTab = button("cxgg-tab cxgg-view-changes", () => pickView("changes"), changeLabel, changeCount);
  const sidebarFilter = el("input", { type: "search", className: "cxgg-input cxgg-sidebar-filter",
    onInput: () => renderNavigation(),
  });
  const navigation = el("nav", { className: "cxgg-nav" });
  sidebar.append(el("div", { className: "cxgg-sidebar-views" }, changesTab, commitsTab),
    sidebarFilter, navigation);
  const searchEl = el("input", {
    type: "search",
    className: "cxgg-input",
    "data-cxgg-search": "1",
    onCompositionstart: () => clearTimeout(searchTimer),
    onCompositionend: scheduleSearch,
    onInput: (event) => {
      if (!event.isComposing) scheduleSearch();
    },
  });
  const headerEl = el("div", { className: "cxgg-toolbar" }, sidebarToggle, branchDetails, filterStatus, clearFilter,
    el("div", { className: "cxgg-toolbar-end" }, searchEl, refreshBtn, closeBtn),
  );

  const listPaneEl = el("div", { className: "cxgg-list-pane" });
  const loadMoreBtn = button("cxgg-btn", () => void loadOverview({ append: true }));
  const loadMoreMessage = el("span", { className: "cxgg-load-more-error", role: "status" });
  const loadMoreEl = el("div", { className: "cxgg-load-more" }, loadMoreMessage, loadMoreBtn);
  const splitterEl = el("div", { className: "cxgg-splitter", role: "separator", "aria-orientation": "horizontal" });
  const backBtn = button("cxgg-btn cxgg-btn-icon cxgg-detail-back", () => {
    navigateCommit(state.navStack.pop());
  }, "←");
  const detailCommitTab = button("cxgg-detail-tab", () => switchDetailTab("commits"));
  const detailChangesTab = button("cxgg-detail-tab", () => switchDetailTab("changes"));
  const copyBtn = button("cxgg-btn", copyHash);
  const wrapBtn = button("cxgg-btn", () => {
    detailPaneEl.classList.toggle("cxgg-diff-wrap");
    updateWrapLabel();
  });
  const detailBar = el("div", { className: "cxgg-detail-bar" },
    el("div", { className: "cxgg-detail-tabs" }, backBtn, detailCommitTab, detailChangesTab),
    el("div", { className: "cxgg-controls" }, copyBtn, wrapBtn, button("cxgg-btn", closeDetail, "✕")),
  );
  const detailBodyEl = el("div", { className: "cxgg-detail-body" });
  const diffSlotEl = el("div", { className: "cxgg-diff-box" });
  const detailScrollEl = el("div", { className: "cxgg-detail-scroll" }, detailBodyEl, diffSlotEl);
  const detailPaneEl = el("div", { className: "cxgg-detail-pane" }, detailBar, detailScrollEl);
  const mainEl = el("div", { className: "cxgg-main" }, listPaneEl, splitterEl, detailPaneEl);
  const backdrop = button("cxgg-sidebar-backdrop", closeSidebar);
  backdrop.tabIndex = -1;
  root.append(sidebar, backdrop, el("div", { className: "cxgg-workspace" }, headerEl, mainEl));
  container.replaceChildren(root);

  const SPLIT_KEY = "cxgg.splitRatio";
  const DEFAULT_SPLIT = 46;
  const setSplit = (percent) => {
    listPaneEl.style.flexBasis = `${Math.max(20, Math.min(80, percent))}%`;
  };
  const saveSplit = () => localStorage.setItem(SPLIT_KEY, parseFloat(listPaneEl.style.flexBasis));
  setSplit(Number(localStorage.getItem(SPLIT_KEY)) || DEFAULT_SPLIT);
  splitterEl.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    splitterEl.setPointerCapture(event.pointerId);
  });
  splitterEl.addEventListener("pointermove", (event) => {
    if (!splitterEl.hasPointerCapture(event.pointerId)) return;
    const { top, height } = mainEl.getBoundingClientRect();
    setSplit(((event.clientY - top - splitterEl.offsetHeight / 2) / height) * 100);
  });
  splitterEl.addEventListener("pointerup", (event) => {
    if (splitterEl.hasPointerCapture(event.pointerId)) saveSplit();
  });
  splitterEl.addEventListener("dblclick", () => {
    setSplit(DEFAULT_SPLIT);
    saveSplit();
  });

  function scheduleSearch() {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      const query = searchEl.value.trim();
      if (query === state.searchQuery) return;
      state.revealedCommitHash = null;
      state.searchQuery = query;
      void loadOverview();
    }, 260);
  }

  function switchTab(tab) {
    if (state.activeTab === tab) return;
    listScroll.set(state.activeTab, [listPaneEl.scrollTop, listPaneEl.scrollLeft]);
    state.activeTab = tab;
    render();
    [listPaneEl.scrollTop, listPaneEl.scrollLeft] = listScroll.get(tab) || [0, 0];
  }

  function closeSidebar() {
    if (!root.classList.contains("cxgg-drawer-open")) return;
    root.classList.remove("cxgg-drawer-open");
    focusView();
  }

  function toggleSidebar() {
    const wide = root.getBoundingClientRect().width >= SIDEBAR_BREAKPOINT;
    root.classList.toggle(wide ? "cxgg-sidebar-collapsed" : "cxgg-drawer-open");
    if (!wide && root.classList.contains("cxgg-drawer-open")) sidebarFilter.focus({ preventScroll: true });
  }

  function pickView(tab) {
    closeSidebar();
    const wasPinned = detailPinned;
    detailPinned = false;
    if (state.activeTab !== tab) switchTab(tab);
    else if (wasPinned) renderDetail();
  }

  function openFirstChange() {
    const section = CHANGE_SECTIONS.find((key) => state.overview?.changes[key].length);
    if (section) delete state.collapsedSections[section];
    switchTab("changes");
    if (section) listPaneEl.querySelector(".cxgg-file-row").click();
  }

  function switchDetailTab(tab) {
    if (tab === state.activeTab) return;
    detailPinned = tab === "changes" && Boolean(state.selectedCommitHash);
    if (tab === "changes" && !state.selectedChange) openFirstChange();
    else switchTab(tab);
  }

  function setRefFilter(ref, label) {
    state.branchFilter = ref;
    state.filterLabel = label;
    state.branchSelections.clear();
    applyRefFilter();
  }

  function applyRefFilter() {
    state.revealedCommitHash = null;
    pickView("commits");
    focusView();
    void loadOverview();
  }

  function toggleBranchFilter(ref, label) {
    if (state.branchFilter !== "all" && state.branchFilter !== "HEAD" && !state.branchFilter.startsWith("refs/tags/")) {
      state.branchSelections.set(state.branchFilter, state.filterLabel);
    }
    state.branchFilter = "all";
    state.filterLabel = "";
    if (!state.branchSelections.delete(ref)) state.branchSelections.set(ref, label);
    applyRefFilter();
  }

  function updateBranchPreferences(key, change) {
    const saved = readBranchPreferences();
    const root = state.overview?.repoRoot || state.cwd;
    const prefs = branchPreferences(root, saved);
    prefs[key] = change(prefs[key]);
    localStorage.setItem(BRANCH_PREFS_KEY, JSON.stringify({ ...saved, [root]: prefs }));
  }

  function toggleBranchPreference(key, ref) {
    updateBranchPreferences(key, (refs) => refs.includes(ref) ? refs.filter((item) => item !== ref) : [...refs, ref]);
    renderNavigation();
    if (key === "hidden") void loadOverview();
  }

  function focusView() {
    root.focus({ preventScroll: true });
  }

  function onKeyDown(event) {
    const target = event.target;
    if (event.key === "Escape") {
      if (target.closest("input, select, textarea")) return;
      const drawer = root.classList.contains("cxgg-drawer-open") && root.getBoundingClientRect().width < SIDEBAR_BREAKPOINT;
      if (!drawer && detailPaneEl.hidden && !onClose) return;
      event.preventDefault();
      event.stopPropagation();
      if (drawer) closeSidebar();
      else if (!detailPaneEl.hidden) closeDetail();
      else onClose();
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    if (target?.closest?.("button:not(.cxgg-commit-row):not(.cxgg-uncommitted-row), a, select, input, textarea")) return;
    const commit = commitsTabActive();
    const rows = [...listPaneEl.querySelectorAll(commit ? "[data-hash]" : ".cxgg-file-row")];
    if (rows.length === 0) return;
    event.preventDefault();
    event.stopPropagation();
    const selectedClass = commit ? "cxgg-commit-row-selected" : "cxgg-file-row-selected";
    const selected = rows.findIndex((row) => row.classList.contains(selectedClass));
    const down = event.key === "ArrowDown";
    const virtual = commit ? listPaneEl.querySelector(".cxgg-uncommitted-row") : null;
    const fromVirtual = virtual && target.closest(".cxgg-uncommitted-row") === virtual;
    const index = down ? selected + 1 : (selected < 0 ? rows.length - 1 : selected - 1);
    let next = rows[index];
    if (fromVirtual) next = down ? rows[0] : null;
    else if (!down && selected === 0 && virtual) next = virtual;
    if (!next) return;
    if (next !== virtual && next !== rows[selected]) next.click();
    if (commit) next.focus({ preventScroll: true });
    next.scrollIntoView({ block: "nearest" });
  }

  function clearCommitSelection() {
    commitReqId += 1;
    state.navStack.length = 0;
    state.selectedCommitHash = null;
    state.revealedCommitHash = null;
    state.selectedStash = null;
    state.commitDetail = null;
    state.commitDetailLoading = false;
    state.commitDetailError = null;
    state.commitDiffs.clear();
    if (commitsTabActive()) {
      selectRow(listPaneEl, "cxgg-commit-row-selected");
      renderDetail();
    }
  }

  function clearWorkingSelection() {
    workingDiffReqId += 1;
    detailPinned = false;
    state.selectedChange = null;
    state.workingDiff = null;
    if (!commitsTabActive()) {
      selectRow(listPaneEl, "cxgg-file-row-selected");
      renderDetail();
    }
  }

  function closeDetail() {
    const wasStash = state.selectedStash;
    detailPinned = false;
    if (commitsTabActive()) clearCommitSelection();
    else clearWorkingSelection();
    if (wasStash && commitsTabActive()) renderNavigation();
    focusView();
  }

  function changeRepository(cwd, isRemote) {
    if (state.cwd !== cwd || state.isRemote !== isRemote) {
      state.overview = null;
      state.commits = [];
      state.hasMore = false;
      listScroll.clear();
      state.searchQuery = "";
      searchEl.value = "";
      clearTimeout(searchTimer);
    }
    state.cwd = cwd;
    state.isRemote = isRemote;
    state.branchFilter = "all";
    state.filterLabel = "";
    state.branchSelections.clear();
    pathInput.value = cwd || "";
    clearCommitSelection();
    clearWorkingSelection();
    void loadOverview();
  }

  function openRepository(value) {
    const cwd = value.trim();
    if (cwd) {
      closeSidebar();
      changeRepository(cwd, false);
    }
  }

  async function loadOverview({ append = false, force = false } = {}) {
    if (isInactive() || (append && (state.loading || state.loadingMore))) return;
    const reqId = ++overviewReqId;
    const cwd = state.cwd;
    const search = state.searchQuery;
    const renderLoading = !state.overview || state.error;
    state.loading = Boolean(state.cwd && !state.isRemote && !append);
    state.loadingMore = append;
    state.loadMoreError = null;
    if (!append) {
      state.error = null;
      renderHeader();
      if (renderLoading) renderList();
      if (renderLoading) renderDetail();
    }
    updateLoadMore();
    if (!cwd || state.isRemote) return;

    try {
      const branches = [...state.branchSelections.keys()];
      const hiddenBranches = branchPreferences(cwd).hidden;
      const data = await invoke("git.overview", {
        cwd,
        branch: state.branchFilter,
        ...(branches.length ? { branches } : {}),
        ...(hiddenBranches.length ? { hiddenBranches } : {}),
        ...(force ? { force: true } : {}),
        search,
        limit: 120,
        skip: append ? state.commits.length : 0,
      });
      if (isInactive() || reqId !== overviewReqId) return;
      state.overview = data;
      if (data.repoRoot) {
        state.cwd = data.repoRoot;
        pathInput.value = data.repoRoot;
      }
      if (Array.isArray(data.discoveredRepos)) {
        state.discoveredRepos = data.discoveredRepos;
      } else if (!append) {
        state.discoveredRepos = [];
      }
      // The first request can start in a subdirectory or a multi-repo workspace.
      if (!append && cwd !== state.cwd && state.branchFilter === "all" && !branches.length) {
        const canonical = branchPreferences(state.cwd).hidden;
        if (canonical.length !== hiddenBranches.length || canonical.some((ref) => !hiddenBranches.includes(ref))) {
          return loadOverview();
        }
      }
      if (append) {
        const seen = new Set(state.commits.map((commit) => commit.hash));
        state.commits = state.commits.concat(data.commits.filter((commit) => !seen.has(commit.hash)));
      } else {
        const selected = state.selectedCommitHash;
        const offListParent = state.navStack.length > 0 && !state.commits.some((item) => item.hash === selected);
        state.commits = data.commits;
        if (selected && !state.commits.some((item) => item.hash === selected) &&
            selected !== state.revealedCommitHash &&
            !data.stashes?.some((stash) => stash.hash === state.selectedStash) &&
            (!offListParent || search !== state.loadedSearchQuery)) {
          clearCommitSelection();
        }
        state.loadedSearchQuery = search;
        if (state.selectedChange) {
          const { section, path } = state.selectedChange;
          const matched = data.changes[section].find((file) => file.path === path);
          if (matched) void loadWorkingDiff(matched);
          else clearWorkingSelection();
        }
      }
      state.hasMore = data.hasMore;
      if (data.repoRoot && !state.recentRepos.includes(data.repoRoot)) {
        state.recentRepos = [data.repoRoot, ...state.recentRepos].slice(0, 20);
      }
    } catch (err) {
      if (isInactive() || reqId !== overviewReqId) return;
      const message = err instanceof Error ? err.message : String(err);
      if (append) {
        state.loadMoreError = message;
      } else {
        state.error = message;
        state.overview = null;
        state.commits = [];
        state.hasMore = false;
      }
    } finally {
      if (!isInactive() && reqId === overviewReqId) {
        state.loading = false;
        state.loadingMore = false;
        if (state.loadMoreError !== null) updateLoadMore();
        else renderOverview();
      }
    }
  }

  function commitRow(hash) {
    return listPaneEl.querySelector(`[data-hash="${hash}"]`);
  }

  function navigateCommit(hash) {
    focusView();
    void loadCommitDetail(hash);
    commitRow(hash)?.scrollIntoView({ block: "nearest" });
  }

  function revealCommit(hash) {
    const filtered = state.branchFilter !== "all" || state.branchSelections.size || state.searchQuery;
    const clearFilters = filtered && !state.commits.some((item) => item.hash === hash);
    state.navStack.length = 0;
    state.selectedStash = null;
    state.revealedCommitHash = hash;
    if (clearFilters) {
      clearTimeout(searchTimer);
      searchEl.value = "";
      state.searchQuery = "";
      state.branchFilter = "all";
      state.filterLabel = "";
      state.branchSelections.clear();
    }
    pickView("commits");
    navigateCommit(hash);
    if (clearFilters) void loadOverview();
  }

  async function loadCommitDetail(hash) {
    if (isInactive()) return;
    const reqId = ++commitReqId;
    state.selectedCommitHash = hash;
    state.commitDetail = null;
    state.commitDetailLoading = true;
    state.commitDetailError = null;
    state.commitDiffs.clear();
    selectRow(listPaneEl, "cxgg-commit-row-selected", commitRow(hash));
    renderDetail();

    try {
      const detail = await invoke("git.commit", { cwd: state.cwd, hash });
      if (isInactive() || reqId !== commitReqId) return;
      state.commitDetail = detail;
      const firstFile = detail.files[0];
      const firstDiff = { loading: true };
      if (firstFile) state.commitDiffs.set(firstFile.path, firstDiff);
      state.commitDetailLoading = false;
      if (commitsTabActive()) renderDetail();
      if (firstFile) void loadCommitDiff(hash, firstFile, firstDiff);
    } catch (err) {
      if (isInactive() || reqId !== commitReqId) return;
      state.commitDetailError = err instanceof Error ? err.message : String(err);
      state.commitDetailLoading = false;
      if (commitsTabActive()) renderDetail();
    }
  }

  async function loadCommitDiff(hash, file, entry) {
    if (isInactive() || state.commitDiffs.get(file.path) !== entry) return;
    let result;
    try {
      const diff = await invoke("git.commitDiff", {
        cwd: state.cwd, hash, file: file.path, oldPath: file.oldPath ?? null,
      });
      result = { diffText: diff.diff, truncated: diff.truncated, binary: diff.binary };
    } catch (err) {
      result = { error: err instanceof Error ? err.message : String(err) };
    }
    if (isInactive() || state.commitDiffs.get(file.path) !== entry) return;
    state.commitDiffs.set(file.path, result);
    if (commitsTabActive()) renderInlineDiff(file);
  }

  async function loadWorkingDiff(file) {
    const reqId = ++workingDiffReqId;
    const showDrawer = state.selectedChange === null;
    state.selectedChange = file;
    state.workingDiff = { loading: true };
    if (!commitsTabActive()) {
      if (showDrawer) renderDetail();
      else renderDiff();
    }

    try {
      const diff = await invoke("git.workingDiff", {
        cwd: state.cwd, file: file.path, oldPath: file.oldPath ?? null, section: file.section,
      });
      if (isInactive() || reqId !== workingDiffReqId) return;
      state.workingDiff = { diffText: diff.diff, truncated: diff.truncated, binary: diff.binary };
    } catch (err) {
      if (isInactive() || reqId !== workingDiffReqId) return;
      state.workingDiff = { error: err instanceof Error ? err.message : String(err) };
    }
    if (!commitsTabActive()) renderDiff();
  }

  function selectRow(pane, className, row) {
    const previous = pane.querySelector(`.${className}`);
    if (previous === row) return;
    previous?.classList.remove(className);
    row?.classList.add(className);
  }

  function updateOptions(select, options, value) {
    if (select.options.length !== options.length || options.some(([key, label], index) => {
      const option = select.options[index];
      return option.value !== key || option.text !== label;
    })) {
      select.replaceChildren(...options.map(([key, label]) => el("option", { value: key, text: label })));
    }
    if (select.value !== value) select.value = value;
  }

  function changeCounts() {
    return CHANGE_SECTIONS.map((key) => state.overview?.changes[key].length ?? 0);
  }

  function renderHeader() {
    const zh = isZh();
    const data = state.overview;
    const hasSubRepos = state.discoveredRepos.length > 1;
    repoNameEl.hidden = hasSubRepos;
    repoNameEl.textContent = data?.repoName || state.cwd || (zh ? "未选择仓库" : "No Repository");
    repoNameEl.title = data?.repoRoot || state.cwd || "";
    subRepoSelect.hidden = !hasSubRepos;
    if (hasSubRepos) {
      subRepoSelect.title = zh ? "切换当前工作区下的 Git 仓库" : "Switch Git repository in workspace";
      const opts = state.discoveredRepos.map((repo) => [repo.path, repo.name]);
      const currentPath = data?.repoRoot || state.cwd || opts[0]?.[0] || "";
      updateOptions(subRepoSelect, opts, currentPath);
    }
    branchPillEl.textContent = branchPillEl.title = data?.branch || "";
    branchPillEl.hidden = !data?.branch;

    const counts = [data?.ahead > 0 ? `↑${data.ahead}` : "", data?.behind > 0 ? `↓${data.behind}` : ""].filter(Boolean);
    aheadBehindEl.textContent = counts.join(" ");
    aheadBehindEl.title = data?.upstream || "";
    aheadBehindEl.hidden = counts.length === 0;

    const filters = [state.filterLabel, ...state.branchSelections.values(), state.searchQuery].filter(Boolean);
    const hiddenCount = branchPreferences(data?.repoRoot || state.cwd).hidden.length;
    filterStatus.textContent = [
      filters.length ? `${zh ? "筛选" : "Filtered by"}: ${filters.map((part) => `'${part}'`).join(", ")}` : "",
      hiddenCount ? `${zh ? "已隐藏" : "Hidden"}: ${hiddenCount}` : "",
    ].filter(Boolean).join(" · ");
    filterStatus.title = filterStatus.textContent;
    filterStatus.hidden = clearFilter.hidden = !filters.length && !hiddenCount;
    branchDetails.hidden = !filterStatus.hidden;
    clearFilter.textContent = filters.length ? (zh ? "清除筛选" : "Clear filter") : (zh ? "显示全部" : "Show all");
    sidebarToggle.title = zh ? "切换导航栏" : "Toggle repository sidebar";
    backdrop.title = zh ? "关闭导航栏" : "Close repository sidebar";
    refreshBtn.title = repoRefresh.title = zh ? "刷新 Git 状态" : "Refresh";
    refreshBtn.disabled = repoRefresh.disabled = state.loading;
    if (closeBtn) closeBtn.textContent = zh ? "关闭" : "Close";
    if (showRepoPicker) {
      pathInput.placeholder = zh ? "输入本机 Git 仓库绝对路径后回车..." : "Enter local Git repository path...";
      openBtn.textContent = zh ? "打开" : "Open";
      recentSelect.title = zh ? "最近访问的仓库" : "Recent repositories";
      recentSelect.hidden = state.recentRepos.length === 0;
      const recent = [
        ["", zh ? "最近仓库..." : "Recent repos..."],
        ...state.recentRepos.map((repo) => [repo, repo.split(/[\\/]/).filter(Boolean).pop() || repo]),
      ];
      const picked = data?.repoRoot || state.cwd;
      updateOptions(recentSelect, recent, state.recentRepos.includes(picked) ? picked : "");
    }

    const changeTotal = changeCounts().reduce((total, count) => total + count, 0);
    commitLabel.textContent = zh ? "全部提交" : "All Commits";
    commitsTab.classList.toggle("cxgg-tab-active", commitsTabActive());
    commitsTab.setAttribute("aria-pressed", String(commitsTabActive()));
    changeLabel.textContent = zh ? "本地变更" : "Local Changes";
    changeCount.textContent = changeTotal;
    changeCount.classList.toggle("cxgg-badge-accent", changeTotal > 0);
    changesTab.classList.toggle("cxgg-tab-active", !commitsTabActive());
    changesTab.setAttribute("aria-pressed", String(!commitsTabActive()));
    sidebarFilter.placeholder = zh ? "筛选分支、标签或子模块" : "Filter branches, tags, submodules";
    searchEl.placeholder = zh ? "搜索提交信息、作者或 Hash..." : "Search message, author, or hash...";
  }

  function navGroup(label, key, children, filtered = false, folder = false) {
    if (children.length === 0) return null;
    const body = el("div", { className: "cxgg-nav-group-body" }, ...children);
    const arrow = el("span", { className: "cxgg-nav-caret", "aria-hidden": "true" });
    const toggle = button(folder ? "cxgg-nav-folder" : "cxgg-nav-heading", () => {
      if (body.hidden) collapsedNav.delete(key);
      else collapsedNav.add(key);
      update(!body.hidden);
    }, arrow, folder ? createRepoFolderIcon(12) : null, label);
    function update(collapsed) {
      body.hidden = collapsed;
      arrow.textContent = collapsed ? "▸" : "▾";
      toggle.setAttribute("aria-expanded", String(!collapsed));
    }
    update(!filtered && collapsedNav.has(key));
    return el("div", null, toggle, body);
  }

  function navItem(label, action, { active = false, current = false, suffix = "", title = label, ref } = {}) {
    const row = button("cxgg-nav-row", action,
      el("span", { className: "cxgg-nav-marker", "aria-hidden": "true", text: current ? "✓" : "" }),
      el("span", { className: "cxgg-nav-name", text: label }),
      suffix ? el("span", { className: "cxgg-nav-suffix", text: suffix }) : null,
    );
    row.title = title;
    row.classList.toggle("cxgg-nav-active", active);
    row.classList.toggle("cxgg-nav-current", current);
    if (ref) row.setAttribute("data-cxgg-ref", ref);
    return row;
  }

  function navigationTree(items, key, filtered, renderLeaf) {
    const tree = { folders: new Map(), items: [] };
    for (const item of items) {
      const parts = item.label.split("/");
      const leaf = parts.pop();
      let branch = tree;
      for (const part of parts) {
        if (!branch.folders.has(part)) branch.folders.set(part, { folders: new Map(), items: [] });
        branch = branch.folders.get(part);
      }
      branch.items.push(renderLeaf(item, leaf));
    }
    function rows(node, prefix) {
      return [
        ...[...node.folders].map(([name, child]) => navGroup(name, `${prefix}/${name}`, rows(child, `${prefix}/${name}`), filtered, true)),
        ...node.items,
      ];
    }
    return rows(tree, key);
  }

  function branchAction(kind, title, pressed, onClick) {
    return el("button", { type: "button", className: `cxgg-branch-action cxgg-branch-${kind}`,
      title, "aria-label": title, "aria-pressed": String(pressed), onClick },
    svgEl("svg", { width: 12, height: 12, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor",
      "stroke-width": 1.35, "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" },
    svgEl("path", { d: BRANCH_ACTION_PATHS[kind] })));
  }

  function branchGroups(items, group, filtered, prefs, zh) {
    function row({ ref, label, current }, leaf = label) {
      const pinned = prefs.pinned.includes(ref);
      const hidden = prefs.hidden.includes(ref);
      const active = state.branchFilter === ref || state.branchSelections.has(ref);
      const item = navItem(leaf, () => {
        if (state.branchFilter === ref) setRefFilter("all", "");
        else setRefFilter(ref, label);
      }, { active: commitsTabActive() && active, current, suffix: current ? aheadBehindEl.textContent : "", title: label, ref });
      return el("div", { className: `cxgg-branch-row${hidden ? " cxgg-branch-hidden" : ""}`,
        "data-cxgg-branch": ref },
      item,
      el("div", { className: "cxgg-branch-actions" },
        branchAction("pin", zh ? (pinned ? "取消置顶" : "置顶") : (pinned ? "Unpin" : "Pin"), pinned,
          () => toggleBranchPreference("pinned", ref)),
        branchAction("filter", zh ? (active ? "取消筛选" : "加入筛选") : (active ? "Remove from filter" : "Add to filter"),
          active, () => toggleBranchFilter(ref, label)),
        branchAction("hide", zh ? (hidden ? "显示" : "隐藏") : (hidden ? "Show" : "Hide"), hidden,
          () => toggleBranchPreference("hidden", ref)),
      ));
    }
    const pinned = items.filter((item) => prefs.pinned.includes(item.ref)).map((item) => row(item));
    const tree = navigationTree(items.filter((item) => !prefs.pinned.includes(item.ref)), group, filtered, row);
    return { pinned, tree };
  }

  function submoduleRows(items, filter, zh) {
    const labels = zh
      ? { clean: "已初始化", modified: "已修改", conflict: "冲突", uninitialized: "未初始化，无法打开" }
      : { clean: "Initialized", modified: "Modified", conflict: "Conflict", uninitialized: "Uninitialized, cannot open" };
    const markers = { modified: "+", conflict: "U", uninitialized: "-" };
    const visible = items.filter(({ name, path }) => path.toLowerCase().includes(filter) || name.toLowerCase().includes(filter))
      .map((entry) => ({ ...entry, label: entry.path }));
    return navigationTree(visible, "submodules", filter, (sub, leaf) => {
      const status = labels[sub.state];
      const initialized = sub.state !== "uninitialized";
      const row = navItem(leaf, initialized ? () => openRepository(sub.fullPath) : null, {
        title: `${sub.path} · ${sub.name} · ${status}`,
        suffix: markers[sub.state] ? `${markers[sub.state]} ${status}` : "",
      });
      row.setAttribute("data-cxgg-submodule", sub.path);
      if (!initialized) row.setAttribute("aria-disabled", "true");
      return row;
    });
  }

  function renderNavigation() {
    const zh = isZh();
    const filter = sidebarFilter.value.trim().toLowerCase();
    const { scrollTop } = navigation;
    const data = state.overview;
    const headLabel = zh ? "仅当前 HEAD" : "Current HEAD";
    const head = data && headLabel.toLowerCase().includes(filter) ? navItem(headLabel,
      () => state.branchFilter === "HEAD" ? setRefFilter("all", "") : setRefFilter("HEAD", headLabel),
      { active: commitsTabActive() && state.branchFilter === "HEAD", ref: "HEAD" }) : null;
    const branches = (data?.branches || []).map((branch) => ({
      ...branch, ref: branch.ref || branch.name, label: branch.ref?.replace(/^refs\/(heads|remotes)\//, "") || branch.name,
    })).filter(({ label }) => label.toLowerCase().includes(filter))
      .sort((a, b) => a.label.localeCompare(b.label));
    const prefs = branchPreferences(data?.repoRoot || state.cwd);
    const local = branchGroups(branches.filter((item) => !item.remote), "branches", filter, prefs, zh);
    const remote = branchGroups(branches.filter((item) => item.remote), "remotes", filter, prefs, zh);
    const groups = [
      navGroup(zh ? "工作树" : "Worktrees", "worktrees", (data?.worktrees || []).map((tree) =>
        navItem(tree.name, () => openRepository(tree.path), { active: tree.current, current: tree.current, title: tree.path, suffix: tree.branch }))),
      navGroup(zh ? "分支" : "Branches", "branches",
        [...local.pinned, ...(head ? [head] : []), ...local.tree], filter),
      navGroup(zh ? "远端" : "Remotes", "remotes",
        [...remote.pinned, ...remote.tree], filter),
      navGroup(zh ? "标签" : "Tags", "tags", (data?.tags || []).filter((tag) => tag.toLowerCase().includes(filter)).map((tag) => {
        const ref = `refs/tags/${tag}`;
        return navItem(tag, () => state.branchFilter === ref ? setRefFilter("all", "") : setRefFilter(ref, tag),
          { active: commitsTabActive() && state.branchFilter === ref, ref });
      }), filter),
      navGroup(zh ? "贮藏" : "Stashes", "stashes", (data?.stashes || []).map((stash) =>
        navItem(stash.ref, () => {
          pickView("commits");
          state.navStack.length = 0;
          state.selectedStash = stash.hash;
          navigateCommit(stash.hash);
          renderNavigation();
        }, { active: state.selectedCommitHash === stash.hash, suffix: stash.message, title: stash.message }))),
      navGroup(zh ? "子模块" : "Submodules", "submodules", submoduleRows(data?.submodules || [], filter, zh), filter),
    ];
    navigation.replaceChildren(...groups.filter(Boolean));
    navigation.scrollTop = scrollTop;
  }

  function renderUncommitted(zh, layout, counts) {
    const total = counts.reduce((sum, count) => sum + count, 0);
    const labels = zh ? ["已暂存", "未暂存", "未跟踪"] : ["Staged", "Unstaged", "Untracked"];
    const row = button("cxgg-commit-row cxgg-uncommitted-row", () => {
      openFirstChange();
    },
    createWorkingGraphCell(layout),
    el("span", { className: "cxgg-uncommitted-label", text: `${zh ? "未提交变更" : "Uncommitted Changes"} (${total})` }),
    el("span", { className: "cxgg-uncommitted-badges" },
      ...counts.map((count, index) => count ? el("span", {
        className: `cxgg-badge cxgg-count-${CHANGE_SECTIONS[index]}`,
        text: `${labels[index]} ${count}`,
      }) : null),
    ));
    row.tabIndex = 0;
    return row;
  }

  function updateLoadMore() {
    const zh = isZh();
    const failed = state.loadMoreError !== null;
    loadMoreMessage.hidden = !failed;
    loadMoreMessage.textContent = state.loadMoreError ?? "";
    loadMoreBtn.disabled = state.loading || state.loadingMore;
    loadMoreBtn.textContent = state.loadingMore
      ? (zh ? "加载中..." : "Loading...")
      : failed ? (zh ? "重试" : "Retry") : (zh ? "加载更多提交" : "Load more commits");
  }

  function renderCommits(zh) {
    const layout = computeGraphLayout(state.commits);
    listPaneEl.style.setProperty("--cxgg-graph-w", `${graphWidth(layout.maxLanes)}px`);
    const fragment = document.createDocumentFragment();
    const counts = changeCounts();
    const showUncommitted = !state.searchQuery && counts.some(Boolean);
    if (showUncommitted) fragment.appendChild(renderUncommitted(zh, layout, counts));
    if (state.commits.length === 0) {
      fragment.appendChild(empty(state.loading
        ? (zh ? "正在加载 Git 提交树..." : "Loading commit graph...")
        : (zh ? "未找到匹配的提交记录" : "No commits found")));
    }
    state.commits.forEach((commit, i) => {
      const refs = commit.refs?.length ? el("span", { className: "cxgg-refs" },
        ...commit.refs.slice(0, 3).map((ref) => el("span", {
          className: `cxgg-ref cxgg-ref-${ref.type}`, title: ref.name, text: ref.name,
        })),
      ) : null;
      const selected = state.selectedCommitHash === commit.hash;
      fragment.appendChild(el("div", {
        className: `cxgg-commit-row${selected ? " cxgg-commit-row-selected" : ""}`,
        tabindex: "-1",
        "data-hash": commit.hash,
        title: `${commit.shortHash} — ${commit.subject} (${commit.authorName})`,
        onClick: () => {
          focusView();
          state.navStack.length = 0;
          state.revealedCommitHash = null;
          if (state.selectedCommitHash === commit.hash) closeDetail();
          else {
            const wasStash = state.selectedStash;
            state.selectedStash = null;
            void loadCommitDetail(commit.hash);
            if (wasStash) renderNavigation();
          }
        },
      },
      createGraphSvgCell(layout.rows[i], layout.maxLanes, showUncommitted && i === 0 && layout.rows[i].isHead),
      el("div", { className: "cxgg-commit-content" }, refs, commitSubject(commit.subject)),
      el("span", { className: "cxgg-meta-right" },
        el("span", { className: "cxgg-author", title: commit.authorName }, authorAvatar(commit.authorName),
          el("span", { className: "cxgg-author-name", text: commit.authorName })),
        el("span", { className: "cxgg-hash", text: commit.hash.slice(0, 7) }),
        el("span", { className: "cxgg-time", title: formatRelativeTime(commit.authorTimestamp, zh),
          text: formatCommitDate(commit.authorTimestamp, zh) }),
      )));
    });

    if (state.hasMore) {
      updateLoadMore();
      fragment.appendChild(loadMoreEl);
    }
    return fragment;
  }

  function fileRow(file, selected, onClick) {
    const { name, dir } = splitFilePath(file.path);
    return el("div", {
      className: `cxgg-file-row${selected ? " cxgg-file-row-selected" : ""}`,
      title: filePathLabel(file),
      onClick,
    },
    el("span", { className: statusClass(file.status), text: file.status }),
    el("span", { className: "cxgg-file-name", text: name }),
    dir ? el("span", { className: "cxgg-file-dir", text: dir }) : null);
  }

  function renderChanges(zh) {
    if (state.loading && !state.overview) {
      return empty(zh ? "正在检查工作区状态..." : "Checking working tree...");
    }
    const sections = [
      ["staged", zh ? "已暂存更改 (Staged)" : "Staged Changes"],
      ["unstaged", zh ? "未暂存更改 (Changes)" : "Unstaged Changes"],
      ["untracked", zh ? "未跟踪文件 (Untracked)" : "Untracked Files"],
    ];
    const fragment = document.createDocumentFragment();
    for (const [key, label] of sections) {
      const items = state.overview?.changes?.[key];
      if (!items?.length) continue;
      const collapsed = Boolean(state.collapsedSections[key]);
      const section = el("div", { className: "cxgg-section" },
        button("cxgg-section-header", () => {
          state.collapsedSections[key] = !collapsed;
          renderList();
        },
        el("span", { text: `${collapsed ? "▸" : "▾"} ${label}` }),
        el("span", { className: "cxgg-badge", text: items.length })),
      );
      if (!collapsed) {
        for (const file of items) {
          const selected = state.selectedChange?.section === key && state.selectedChange.path === file.path;
          section.appendChild(fileRow(file, selected, (event) => {
            focusView();
            selectRow(listPaneEl, "cxgg-file-row-selected", event.currentTarget);
            void loadWorkingDiff(file);
          }));
        }
      }
      fragment.appendChild(section);
    }
    return fragment.childElementCount ? fragment : empty(zh ? "工作区干净，没有未提交更改" : "Working tree clean");
  }

  function renderList() {
    const zh = isZh();
    const { scrollTop, scrollLeft } = listPaneEl;
    let content;
    if (state.isRemote) {
      content = empty(zh
        ? "当前会话为远程主机工作区，暂仅支持本机 Git 仓库浏览。"
        : "Remote workspace sessions are not yet supported for local Git Graph.");
    } else if (!state.cwd) {
      content = empty(zh
        ? "当前未关联 Git 工作区，请在上方输入本机仓库路径或先打开一个本地会话。"
        : "No Git workspace selected. Enter a local repository path above or open a local session.");
    } else if (state.error) {
      content = errorBox(state.error);
    } else {
      content = commitsTabActive() ? renderCommits(zh) : renderChanges(zh);
    }
    listPaneEl.replaceChildren(content);
    listPaneEl.scrollTop = scrollTop;
    listPaneEl.scrollLeft = scrollLeft;
  }

  function updateDrawerVisibility() {
    const selected = commitsTabActive() ? state.selectedCommitHash : state.selectedChange;
    const visible = Boolean(state.cwd && !state.isRemote && !state.error && (selected || detailPinned));
    splitterEl.hidden = detailPaneEl.hidden = !visible;
    listPaneEl.classList.toggle("cxgg-list-pane-split", visible);
    return visible;
  }

  function updateDetailTitle() {
    const commit = commitsTabActive();
    backBtn.hidden = !commit || state.navStack.length === 0;
    backBtn.title = isZh() ? "返回上一个提交" : "Back to previous commit";
    copyBtn.hidden = !commit;
    detailCommitTab.textContent = isZh() ? "提交" : "Commit";
    detailChangesTab.textContent = isZh() ? "变更" : "Changes";
    detailCommitTab.classList.toggle("cxgg-detail-tab-active", commit);
    detailChangesTab.classList.toggle("cxgg-detail-tab-active", !commit);
    detailCommitTab.setAttribute("aria-pressed", String(commit));
    detailChangesTab.setAttribute("aria-pressed", String(!commit));
  }

  function updateWrapLabel() {
    const wrap = detailPaneEl.classList.contains("cxgg-diff-wrap");
    wrapBtn.textContent = isZh() ? (wrap ? "取消换行" : "自动换行") : (wrap ? "No Wrap" : "Wrap");
  }

  function resetCopyLabel() {
    clearTimeout(copyTimer);
    copyBtn.textContent = isZh() ? "复制 SHA" : "Copy SHA";
  }

  function copyHash() {
    const hash = state.selectedCommitHash;
    if (!navigator.clipboard) return;
    navigator.clipboard.writeText(state.commitDetail?.hash || hash).then(() => {
      if (isInactive() || state.selectedCommitHash !== hash) return;
      clearTimeout(copyTimer);
      copyBtn.textContent = isZh() ? "已复制" : "Copied";
      copyTimer = setTimeout(resetCopyLabel, 1200);
    }).catch(() => {});
  }

  function identity(label, name, email, timestamp, same = false) {
    return el("div", { className: "cxgg-identity" },
      el("span", { className: "cxgg-meta-label", text: label }),
      el("div", { className: "cxgg-identity-person" }, authorAvatar(name),
        el("div", { className: "cxgg-identity-text" },
          el("strong", { text: name }),
          same ? null : el("span", { text: `<${email}>` }),
          el("time", { text: formatFullDate(timestamp) }),
        ),
      ),
    );
  }

  function renderInlineDiff(file) {
    const row = inlineRows.get(file.path);
    if (!row) return;
    const diff = state.commitDiffs.get(file.path);
    row.toggle.setAttribute("aria-expanded", String(Boolean(diff)));
    row.caret.textContent = diff ? "▾" : "▸";
    row.slot.hidden = !diff;
    if (diff) row.slot.replaceChildren(buildDiffView({ ...diff, file, zh: isZh() }));
    else row.slot.replaceChildren();
    const all = state.commitDiffs.size === state.commitDetail.files.length;
    expandAllButton.textContent = isZh() ? (all ? "全部收起" : "全部展开") : (all ? "Collapse All" : "Expand All");
  }

  async function toggleAllDiffs(detail) {
    const collapse = state.commitDiffs.size === detail.files.length;
    if (collapse) state.commitDiffs.clear();
    const pending = [];
    for (const file of detail.files) {
      if (!collapse && !state.commitDiffs.has(file.path)) {
        const entry = { loading: true };
        state.commitDiffs.set(file.path, entry);
        pending.push([file, entry]);
      }
      if (collapse || state.commitDiffs.get(file.path)?.loading) renderInlineDiff(file);
    }
    if (pending.length === 0) return;

    const remaining = [];
    let batchSupported = pending.length > 1;
    const BATCH_SIZE = 12;
    for (let i = 0; i < pending.length && batchSupported; i += BATCH_SIZE) {
      if (isInactive()) return;
      const chunk = pending.slice(i, i + BATCH_SIZE);
      try {
        const batch = await invoke("git.commitDiffs", {
          cwd: state.cwd,
          hash: detail.hash,
          files: chunk.map(([file]) => ({ path: file.path, oldPath: file.oldPath ?? null })),
        });
        if (!batch || typeof batch !== "object" || !batch.diffs || typeof batch.diffs !== "object") {
          batchSupported = false;
          remaining.push(...pending.slice(i));
          break;
        }
        for (const [file, entry] of chunk) {
          if (isInactive() || state.commitDiffs.get(file.path) !== entry) continue;
          if (Object.hasOwn(batch.diffs, file.path)) {
            const diff = batch.diffs[file.path];
            state.commitDiffs.set(file.path, {
              diffText: diff.diff,
              truncated: diff.truncated,
              binary: diff.binary,
            });
            if (commitsTabActive()) renderInlineDiff(file);
          } else {
            remaining.push([file, entry]);
          }
        }
      } catch {
        batchSupported = false;
        remaining.push(...pending.slice(i));
        break;
      }
    }
    if (!batchSupported && remaining.length === 0) remaining.push(...pending);

    // Bounded concurrency (max 4) stays well under CodexHost's 32 in-flight backend call limit.
    let cursor = 0;
    const workers = Array.from({ length: Math.min(4, remaining.length) }, async () => {
      while (cursor < remaining.length && !isInactive()) {
        const [file, entry] = remaining[cursor++];
        await loadCommitDiff(detail.hash, file, entry);
      }
    });
    await Promise.all(workers);
  }

  function renderCommitCard(zh) {
    const detail = state.commitDetail;
    const committer = detail.committerName || detail.authorName;
    const email = detail.committerEmail || detail.authorEmail;
    const time = detail.committerTimestamp || detail.authorTimestamp;
    const same = committer === detail.authorName && email === detail.authorEmail;
    const refs = el("div", { className: "cxgg-commit-refs" },
      el("div", { className: "cxgg-sha-line" },
        el("span", { className: "cxgg-meta-label", text: "SHA" }),
        el("code", { text: detail.hash }),
      ),
    );
    if (detail.parents.length) {
      const links = el("div", { className: "cxgg-parents" },
        el("span", { className: "cxgg-meta-label", text: zh ? "父提交" : "Parents" }),
      );
      for (const hash of detail.parents) {
        const link = button("cxgg-parent-link", () => {
          state.navStack.push(state.selectedCommitHash);
          navigateCommit(hash);
        }, hash.slice(0, 7));
        link.title = hash;
        links.appendChild(link);
      }
      refs.appendChild(links);
    }
    const card = el("div", { className: "cxgg-commit-card" },
      el("div", { className: "cxgg-identities" },
        identity(zh ? "作者" : "Author", detail.authorName, detail.authorEmail, detail.authorTimestamp),
        identity(zh ? "提交者" : "Committer", committer, email, time, same),
      ),
      refs,
      el("div", { className: "cxgg-message" },
        el("div", { className: "cxgg-commit-card-subject", text: detail.subject }),
        detail.body ? el("div", { className: "cxgg-commit-card-body", text: detail.body }) : null,
      ),
    );
    const filesBox = el("div", { className: "cxgg-files-box" });
    expandAllButton = button("cxgg-btn cxgg-expand-all", () => void toggleAllDiffs(detail));
    if (detail.files.length) filesBox.appendChild(el("div", { className: "cxgg-files-toolbar" },
      el("span", { text: zh ? `改动文件 (${detail.files.length})` : `Changed files (${detail.files.length})` }),
      expandAllButton,
    ));
    for (const file of detail.files) {
      const caret = el("span", { className: "cxgg-nav-caret", "aria-hidden": "true" });
      const slot = el("div", { className: "cxgg-inline-diff cxgg-diff-box" });
      const toggle = button("cxgg-file-row cxgg-inline-file", () => {
        if (state.commitDiffs.delete(file.path)) {
          renderInlineDiff(file);
        } else {
          const entry = { loading: true };
          state.commitDiffs.set(file.path, entry);
          renderInlineDiff(file);
          void loadCommitDiff(detail.hash, file, entry);
        }
      }, caret, el("span", { className: statusClass(file.status), text: file.status }),
      el("span", { className: "cxgg-inline-path", text: filePathLabel(file) }), fileStats(file));
      toggle.title = filePathLabel(file);
      inlineRows.set(file.path, { caret, slot, toggle });
      filesBox.append(toggle, slot);
      renderInlineDiff(file);
    }
    detailBodyEl.replaceChildren(card, filesBox);
  }

  function renderDiff() {
    diffSlotEl.hidden = commitsTabActive();
    if (diffSlotEl.hidden) diffSlotEl.replaceChildren();
    else diffSlotEl.replaceChildren(buildDiffView({ ...state.workingDiff, file: state.selectedChange, zh: isZh() }));
  }

  function renderDetail() {
    inlineRows.clear();
    if (!updateDrawerVisibility()) {
      detailBodyEl.replaceChildren();
      diffSlotEl.replaceChildren();
      return;
    }
    const zh = isZh();
    updateDetailTitle();
    updateWrapLabel();
    resetCopyLabel();
    if (commitsTabActive() && state.commitDetail) {
      renderCommitCard(zh);
    } else if (commitsTabActive() && state.commitDetailLoading) {
      detailBodyEl.replaceChildren(empty(zh ? "正在加载提交详情..." : "Loading commit details..."));
    } else if (commitsTabActive() && state.commitDetailError) {
      detailBodyEl.replaceChildren(errorBox(state.commitDetailError));
    } else {
      detailBodyEl.replaceChildren();
    }
    renderDiff();
  }

  function renderOverview() {
    const reveal = commitsTabActive() && state.revealedCommitHash === state.selectedCommitHash
      ? state.revealedCommitHash : null;
    const scrollToReveal = reveal && !commitRow(reveal);
    renderHeader();
    renderList();
    renderNavigation();
    updateDrawerVisibility();
    if (scrollToReveal) commitRow(reveal)?.scrollIntoView({ block: "nearest" });
  }

  function render() {
    if (isInactive()) return;
    renderOverview();
    renderDetail();
  }

  render();
  if (state.cwd) void loadOverview();

  return {
    setSession({ cwd, isRemote = false }) {
      if (state.cwd !== cwd || state.isRemote !== isRemote) changeRepository(cwd, isRemote);
    },
    setRecentRepos(repos) {
      if (Array.isArray(repos)) {
        state.recentRepos = repos;
        renderHeader();
      }
    },
    refresh() {
      void loadOverview();
    },
    focus: focusView,
    revealCommit,
    rerender: render,
    dispose() {
      disposed = true;
      clearTimeout(searchTimer);
      clearTimeout(copyTimer);
      root.remove();
    },
  };
}
