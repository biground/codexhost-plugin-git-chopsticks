/**
 * Web host integration for git-graph:
 * 1. Tracks the active session cwd and syncs it to the shared backend.
 * 2. Injects a native-styled "Git Graph" entry card into the right sidebar Start Page
 *    (`[data-sidebar-right-guide]`), matching Workspace Files / Terminal / Browser.
 * 3. The card, tab strip button and shortcut open Git Graph below the native tabs.
 */
import { createGitGraphIcon, el, formatRelativeTime, mountGitGraphView, svgEl } from "../shared/git-view.mjs";

const ENTRY_ATTR = "data-cx-git-graph-guide-entry";
const OVERLAY_ATTR = "data-cx-git-graph-overlay";
const TAB_BUTTON_ATTR = "data-cx-git-graph-tab-btn";
const PANEL = "[data-sidebar-right-panel][data-sidebar-right-open]";
const GUIDE = "[data-sidebar-right-guide]";
const STRIP = "[data-dockkit-strip]";
const HIDDEN = "[hidden], [aria-hidden='true']";
const RIGHT_SIDEBAR = "[data-sidebar-right-panel], [data-sidebar-right-guide], [data-dockkit-pane]";
const COMPOSER = '[data-cx-region="composer-dock"]';
const CONVERSATION = '[data-cx-region="conversation"]';
const APP = '[data-cx-region="app"]';
const SHORTCUT_LABEL = "Ctrl+Alt+G";

function isZh() {
  const lang = document.documentElement.lang || navigator.language || "";
  return lang.toLowerCase().startsWith("zh");
}

function graphLabel(zh) {
  return zh ? "Git 筷子" : "Git Chopsticks";
}

function updateGuideLabel(entry, zh) {
  entry.querySelector(".cxgg-guide-title").textContent = graphLabel(zh);
  entry.querySelector(".cxgg-guide-desc").textContent = zh
    ? "查看提交树、Commit Diff 与工作区变更"
    : "Inspect commit graph, diffs, and working tree changes";
}

function createComposerGit(api, openGraph) {
  let mount;
  let session;
  let summary;
  let request;
  let popover;
  let contextMenu = null;
  let toastTimer = null;
  const branch = el("span", { className: "cxgg-dock-label" });
  const syncValue = el("span");
  const sync = el("span", { className: "cxgg-dock-sync" },
    svgEl("svg", { width: 13, height: 13, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor",
      "stroke-width": 1.4, "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" },
    svgEl("path", { d: "M5 2.5v10m-2.5-2.5L5 12.5 7.5 10M11 13.5v-10m-2.5 2.5L11 3.5 13.5 6" })),
    syncValue,
  );
  const pill = el("button", { type: "button", className: "cxgg-dock-pill", "aria-haspopup": "dialog",
    "aria-expanded": "false", onClick: togglePopover },
    el("span", { className: "cxgg-dock-icon-badge" }, createGitGraphIcon(12)),
    branch,
    sync);

  function formatCommitInfo(commit) {
    const date = commit.authorTimestamp
      ? new Date(commit.authorTimestamp * 1000).toLocaleString()
      : "";
    const author = commit.authorEmail
      ? `${commit.authorName} <${commit.authorEmail}>`
      : commit.authorName;
    const refs = commit.refs?.length ? `\nRefs: ${commit.refs.map((r) => r.name).join(", ")}` : "";
    return `${commit.hash} ${commit.subject}\nAuthor: ${author}${date ? `\nDate: ${date}` : ""}${refs}`;
  }

  function closeContextMenu() {
    if (!contextMenu) return false;
    contextMenu.remove();
    contextMenu = null;
    return true;
  }

  function showCopiedToast(zh) {
    if (!popover) return;
    let toast = popover.querySelector(".cxgg-dock-toast");
    if (!toast) {
      toast = el("div", { className: "cxgg-dock-toast", role: "status" });
      popover.appendChild(toast);
    }
    toast.textContent = zh ? "已复制到剪贴板" : "Copied to clipboard";
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toast.remove();
    }, 1400);
  }

  function copyText(text, zh) {
    closeContextMenu();
    if (!text) return;
    void navigator.clipboard?.writeText?.(text).then(
      () => showCopiedToast(zh),
      () => {},
    );
  }

  function openContextMenu(event, commit) {
    event.preventDefault();
    event.stopPropagation();
    closeContextMenu();
    const zh = isZh();
    const ref = commit.refs?.[0];
    const items = [
      [zh ? "复制完整 Hash" : "Copy Commit Hash", commit.hash],
      [zh ? "复制短 Hash" : "Copy Short Hash", commit.shortHash || commit.hash.slice(0, 7)],
      [zh ? "复制提交信息 (Info)" : "Copy Commit Info", formatCommitInfo(commit)],
      [zh ? "复制提交标题" : "Copy Commit Subject", commit.subject],
      ...(ref ? [[zh ? `复制分支 (${ref.name})` : `Copy Ref (${ref.name})`, ref.name]] : []),
    ];
    contextMenu = el(
      "div",
      { className: "cxgg-context-menu", role: "menu" },
      ...items.map(([label, value]) =>
        el("button", {
          type: "button",
          className: "cxgg-context-item",
          role: "menuitem",
          text: label,
          onClick: (e) => {
            e.stopPropagation();
            copyText(value, zh);
          },
        }),
      ),
    );
    document.body.appendChild(contextMenu);
    const width = contextMenu.offsetWidth || 180;
    const height = contextMenu.offsetHeight || 160;
    const left = Math.max(8, Math.min(event.clientX, window.innerWidth - width - 8));
    const top = Math.max(8, Math.min(event.clientY, window.innerHeight - height - 8));
    contextMenu.style.left = `${Math.round(left)}px`;
    contextMenu.style.top = `${Math.round(top)}px`;
  }

  function closePopover(restoreFocus = false) {
    closeContextMenu();
    if (!popover) return false;
    popover.remove();
    popover = null;
    pill.setAttribute("aria-expanded", "false");
    if (restoreFocus) pill.focus({ preventScroll: true });
    return true;
  }

  function positionPopover() {
    if (!popover) return;
    const rect = pill.getBoundingClientRect();
    const width = Math.min(360, window.innerWidth - 24);
    const above = rect.top - 20;
    const below = window.innerHeight - rect.bottom - 20;
    const placeAbove = above >= 120 || above >= below;
    popover.style.left = `${Math.max(12, Math.min(rect.left, window.innerWidth - width - 12))}px`;
    popover.style.bottom = placeAbove ? `${window.innerHeight - rect.top + 8}px` : "auto";
    popover.style.top = placeAbove ? "auto" : `${rect.bottom + 8}px`;
    popover.style.setProperty("--cxgg-dock-space", `${Math.max(0, placeAbove ? above : below)}px`);
  }

  function showGraph(hash) {
    const cwd = summary.repoRoot || session.cwd;
    closePopover();
    openGraph({ cwd, hash });
  }

  function renderPopover(zh, dirty, tracking) {
    const openLabel = zh ? "在右侧打开 Git 提交树" : "Open Git Graph in right sidebar";
    const repo = summary.repoName || summary.repoRoot || session.cwd;
    const open = el("button", { type: "button", className: "cxgg-dock-open-graph",
      title: openLabel, "aria-label": openLabel, onClick: () => showGraph() }, createGitGraphIcon(16));
    const header = el("header", { className: "cxgg-dock-header" },
      el("div", { className: "cxgg-dock-heading" },
        el("strong", { className: "cxgg-dock-label", title: repo, text: repo }),
        el("span", { className: "cxgg-dock-branch cxgg-dock-label", text: branch.textContent }),
        tracking ? el("span", { className: "cxgg-dock-sync-label", text: tracking }) : null,
      ), open);
    const rows = summary.commits.slice(0, 10).map((commit) => {
      const ref = commit.refs?.[0];
      return el("button", {
        type: "button",
        className: "cxgg-dock-commit",
        title: `${commit.shortHash} — ${commit.subject}`,
        onClick: () => showGraph(commit.hash),
        onContextmenu: (event) => openContextMenu(event, commit),
      },
        el("span", { className: "cxgg-dock-commit-line" },
          ref ? el("span", { className: "cxgg-dock-ref cxgg-dock-label", title: ref.name, text: ref.name }) : null,
          el("span", { className: "cxgg-dock-label", title: commit.subject, text: commit.subject }),
        ),
        el("span", { className: "cxgg-dock-commit-meta" },
          el("span", { className: "cxgg-dock-label", text: commit.authorName }),
          el("span", { text: formatRelativeTime(commit.authorTimestamp, zh) }),
        ),
      );
    });
    popover.setAttribute("aria-label", zh ? "最近提交" : "Recent commits");
    popover.replaceChildren(header,
      ...(dirty ? [el("div", { className: "cxgg-dock-dirty", text: `${zh ? "未提交变更" : "Uncommitted changes"} (${dirty})` })] : []),
      rows.length ? el("div", { className: "cxgg-dock-commits" }, ...rows)
        : el("div", { className: "cxgg-dock-dirty", text: zh ? "暂无提交" : "No commits yet" }),
    );
    positionPopover();
  }

  function render() {
    if (mount) mount.container.hidden = !summary;
    if (!summary) {
      closePopover();
      return;
    }
    const zh = isZh();
    const { staged, unstaged, untracked } = summary.changes;
    const dirty = staged.length + unstaged.length + untracked.length;
    const tracking = `${summary.behind > 0 ? `${summary.behind}↓` : ""}${summary.ahead > 0 ? `${summary.ahead}↑` : ""}`;
    branch.textContent = `${summary.branch}${dirty ? "*" : ""}`;
    syncValue.textContent = tracking;
    sync.hidden = !tracking;
    pill.title = [graphLabel(zh), branch.textContent, tracking].filter(Boolean).join(" · ");
    pill.setAttribute("aria-label", pill.title);
    if (popover) renderPopover(zh, dirty, tracking);
  }

  function togglePopover() {
    if (closePopover() || !summary || !mount) return;
    popover = el("div", { className: "cxgg-dock-panel", role: "dialog", tabindex: "-1" });
    document.body.appendChild(popover);
    pill.setAttribute("aria-expanded", "true");
    render();
    popover.focus({ preventScroll: true });
  }

  async function refresh() {
    if (!mount || request || api.signal.aborted || !session?.cwd || session.isRemote) return;
    const current = api.backend.invoke("git.overview", { cwd: session.cwd, limit: 10 });
    request = current;
    const result = await current.catch(() => null);
    if (request !== current || api.signal.aborted) return;
    request = null;
    summary = result?.ok === false ? null : result;
    render();
  }

  function syncMount() {
    const conversation = document.querySelector(CONVERSATION);
    const dock = conversation ? conversation.querySelector(COMPOSER)
      : !document.querySelector(APP) ? document.querySelector(COMPOSER) : null;
    if (dock && mount?.container.parentElement === dock) {
      if (dock.firstElementChild !== mount.container) dock.insertBefore(mount.container, dock.firstElementChild);
      return;
    }
    if (!mount && !dock) return;
    closePopover();
    mount?.dispose();
    mount = dock ? api.dom.mount("composer-dock", "prepend") : undefined;
    if (!mount) return;
    mount.container.className = "cxgg-composer-git";
    mount.container.setAttribute("data-composer-stat", "codexhost-git");
    mount.container.appendChild(pill);
    render();
    if (!summary) void refresh();
  }

  function onVisible() {
    if (document.visibilityState === "visible") void refresh();
  }

  function onScroll(event) {
    if (popover && (event.target === window || !popover.contains(event.target))) positionPopover();
  }

  document.addEventListener("visibilitychange", onVisible);
  window.addEventListener("focus", onVisible);
  window.addEventListener("resize", positionPopover);
  window.addEventListener("scroll", onScroll, true);

  return {
    syncMount,
    render,
    setSession(next) {
      session = next;
      request = summary = null;
      render();
      void refresh();
    },
    closePopover(restoreFocus = false) {
      if (closeContextMenu()) return true;
      return closePopover(restoreFocus);
    },
    dismissOutside(target) {
      if (contextMenu && !contextMenu.contains(target)) closeContextMenu();
      if (popover && !popover.contains(target) && !pill.contains(target) && !contextMenu?.contains(target)) {
        closePopover();
      }
    },
    dispose() {
      clearTimeout(toastTimer);
      request = summary = null;
      closePopover();
      mount?.dispose();
      mount = undefined;
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
      window.removeEventListener("resize", positionPopover);
      window.removeEventListener("scroll", onScroll, true);
    },
  };
}

export async function activate(api) {
  let currentSession = api.session.getActive();
  let activeView = null;
  let activeOverlay = null;
  let cachedHost = null;
  let pendingOpen = null;
  let mountFrame = null;
  const tabButton = document.createElement("button");
  tabButton.type = "button";
  tabButton.setAttribute(TAB_BUTTON_ATTR, "1");
  tabButton.setAttribute("aria-keyshortcuts", "Control+Alt+G");
  tabButton.setAttribute("aria-pressed", "false");
  tabButton.appendChild(createGitGraphIcon(16));
  updateTabLabel(isZh());
  const composer = createComposerGit(api, requestPanel);
  composer.setSession(currentSession);

  function updateTabLabel(zh) {
    tabButton.title = `${graphLabel(zh)} (${SHORTCUT_LABEL})`;
    tabButton.setAttribute("aria-label", tabButton.title);
  }

  const syncCwdToBackend = (session) => {
    if (session?.cwd && !session.isRemote) {
      void api.backend.invoke("git.setActiveCwd", { cwd: session.cwd }).catch(() => {});
    }
  };

  syncCwdToBackend(currentSession);

  const stopSessionWatch = api.session.onChange((next) => {
    const changed = next?.id !== currentSession?.id ||
      next?.cwd !== currentSession?.cwd || next?.isRemote !== currentSession?.isRemote;
    currentSession = next;
    if (!changed) return;
    pendingOpen = null;
    composer.setSession(next);
    syncCwdToBackend(next);
    if (activeView) {
      activeView.setSession({
        cwd: next?.cwd || null,
        isRemote: Boolean(next?.isRemote),
      });
    }
  });
  function closePanel() {
    activeView?.dispose();
    activeView = null;
    activeOverlay?.remove();
    activeOverlay = null;
    tabButton.setAttribute("aria-pressed", "false");
  }

  function openPanel({ cwd, hash } = {}) {
    if (!activeView) {
      const isRemote = Boolean(currentSession?.isRemote);
      const initialCwd = cwd || currentSession?.cwd || null;
      activeOverlay = el("div", { [OVERLAY_ATTR]: "1", className: "cxgg-web-overlay" });
      cachedHost.appendChild(activeOverlay);
      tabButton.setAttribute("aria-pressed", "true");
      activeView = mountGitGraphView(activeOverlay, {
        invoke: (method, params) => api.backend.invoke(method, params),
        getLocale: () => document.documentElement.lang || navigator.language || "en",
        signal: api.signal,
        initialCwd: isRemote ? null : initialCwd,
        showRepoPicker: false,
        onClose: closePanel,
      });
      if (isRemote) activeView.setSession({ cwd: initialCwd, isRemote });
    } else if (cwd) {
      activeView.setSession({ cwd });
    }
    if (hash) activeView.revealCommit(hash);
    activeView.focus();
  }

  function createGuideEntryButton() {
    const cell = document.createElement("div");
    cell.setAttribute(ENTRY_ATTR, "1");
    cell.className = "cxgg-guide-cell";

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "cxgg-guide-entry";
    btn.setAttribute("aria-keyshortcuts", "Control+Alt+G");

    const iconWrap = document.createElement("span");
    iconWrap.className = "cxgg-guide-icon";
    iconWrap.appendChild(createGitGraphIcon(26));

    const textWrap = document.createElement("span");
    textWrap.className = "cxgg-guide-text";
    const title = document.createElement("span");
    title.className = "cxgg-guide-title";
    const desc = document.createElement("span");
    desc.className = "cxgg-guide-desc";
    textWrap.append(title, desc);

    const kbd = document.createElement("span");
    kbd.className = "cxgg-guide-kbd";
    kbd.textContent = SHORTCUT_LABEL;

    btn.append(iconWrap, textWrap, kbd);
    cell.appendChild(btn);
    updateGuideLabel(cell, isZh());
    return cell;
  }

  function syncMount(anchorGuide) {
    composer.syncMount();

    const panels = [...document.querySelectorAll(PANEL)].filter((node) => !node.closest(HIDDEN));
    const panel = panels.find((node) => node.getBoundingClientRect().width > 0) ||
      panels.find((node) => node.getClientRects().length > 0);
    const guide = anchorGuide?.closest(PANEL) === panel ? anchorGuide : null;
    const pane = guide?.closest("[data-dockkit-pane]");
    const activeStrip = tabButton.parentElement;
    const strip = pane?.querySelector(STRIP) ||
      panel?.querySelector(`[data-dockkit-pane-active] ${STRIP}`) ||
      (panel?.contains(activeStrip) && !activeStrip.closest(HIDDEN) && activeStrip) ||
      panel?.querySelector(STRIP);
    // Dockkit renders the body after the strip, or after its tab-host header.
    const header = strip?.parentElement.matches("[data-dockkit-pane]") ? strip : strip?.parentElement;
    const host = header?.nextElementSibling || null;
    if (cachedHost !== host) {
      cachedHost = host;
      if (host && activeOverlay) host.appendChild(activeOverlay);
    }
    if (!host) {
      if (!panel) closePanel();
      tabButton.remove();
      return false;
    }
    if (tabButton.parentElement !== strip) {
      strip.insertBefore(tabButton, strip.querySelector("[data-dockkit-strip-fill]"));
    }
    return true;
  }

  function requestPanel(request = {}) {
    if (syncMount()) {
      pendingOpen = null;
      openPanel(request);
      return true;
    }
    const expand = [...document.querySelectorAll("[data-sidebar-right-expand]:not(:disabled)")]
      .find((node) => !node.closest(HIDDEN) && node.getBoundingClientRect().width > 0);
    if (!expand && !document.querySelector(PANEL)) return false;
    pendingOpen = request;
    expand?.click();
    scheduleMount();
    return true;
  }

  function togglePanel() {
    if (!activeOverlay && !pendingOpen) return requestPanel();
    pendingOpen = null;
    closePanel();
    return true;
  }

  const onKeyDown = (e) => {
    if (e.key === "Escape" && composer.closePopover(true)) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.altKey && e.code === "KeyG" && !e.repeat && togglePanel()) {
      e.preventDefault();
      e.stopPropagation();
    }
  };
  const onClick = (e) => {
    const target = e.target;
    composer.dismissOutside(target);
    if (target.closest(`[${TAB_BUTTON_ATTR}]`)) {
      e.stopPropagation();
      togglePanel();
    } else if (target.closest(`[${ENTRY_ATTR}] button`)) {
      if (syncMount(target.closest(GUIDE)) && !activeOverlay) openPanel();
    } else if (target.closest("[data-dockkit-tab]")?.closest(PANEL)) {
      pendingOpen = null;
      closePanel();
    }
  };

  function touchesRightSidebar({ target, type, addedNodes, removedNodes }) {
    if (activeOverlay?.contains(target)) return false;
    return target.closest?.(RIGHT_SIDEBAR) ||
      (type === "attributes" && target.querySelector?.(RIGHT_SIDEBAR)) ||
      [...addedNodes, ...removedNodes].some((node) =>
        node.closest?.(RIGHT_SIDEBAR) || node.querySelector?.(RIGHT_SIDEBAR));
  }

  function touchesComposer({ target, type, addedNodes, removedNodes }) {
    return target.matches?.(COMPOSER) ||
      (type === "attributes" && target.matches?.(CONVERSATION)) ||
      [...addedNodes, ...removedNodes].some((node) =>
        node.matches?.(COMPOSER) || node.querySelector?.(COMPOSER));
  }

  function scheduleMount() {
    if (mountFrame !== null) return;
    mountFrame = requestAnimationFrame(() => {
      mountFrame = null;
      if (syncMount() && pendingOpen) {
        const request = pendingOpen;
        pendingOpen = null;
        openPanel(request);
      }
    });
  }

  syncMount();
  const observer = new MutationObserver((records) => {
    if (records.some((record) => touchesRightSidebar(record) || touchesComposer(record))) scheduleMount();
  });
  observer.observe(document.body, {
    subtree: true, childList: true, attributes: true,
    attributeFilter: ["hidden", "aria-hidden", "data-sidebar-right-open", "data-dockkit-pane-active"],
  });
  const languageObserver = new MutationObserver(() => {
    const zh = isZh();
    for (const entry of document.querySelectorAll(`[${ENTRY_ATTR}]`)) updateGuideLabel(entry, zh);
    updateTabLabel(zh);
    composer.render();
    activeView?.rerender();
  });
  languageObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["lang"] });
  window.addEventListener("keydown", onKeyDown, true);
  document.addEventListener("click", onClick, true);

  return () => {
    observer.disconnect();
    languageObserver.disconnect();
    if (mountFrame !== null) cancelAnimationFrame(mountFrame);
    stopSessionWatch();
    composer.dispose();
    window.removeEventListener("keydown", onKeyDown, true);
    document.removeEventListener("click", onClick, true);
    closePanel();
    tabButton.remove();
    for (const node of document.querySelectorAll(`[${ENTRY_ATTR}="1"]`)) {
      node.remove();
    }
  };
}
