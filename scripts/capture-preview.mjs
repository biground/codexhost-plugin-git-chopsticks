/**
 * Capture a real Playwright screenshot of Git Chopsticks (clean CodexHost dark theme,
 * no Fairy skin, using the public codex-host repository) and save to assets/preview.png.
 */
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { activate as activateBackend } from "../backend/index.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO_SAMPLE = resolve(ROOT, "..", "codex-host");
const PLAYWRIGHT_ENTRY = pathToFileURL(
  resolve(ROOT, "..", "codex-host", "node_modules", "playwright", "index.mjs"),
).href;
const EDGE_PATH = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const OUT_PATH = resolve(ROOT, "assets", "preview.png");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
};

const dataDir = mkdtempSync(join(tmpdir(), "cxgg-preview-data-"));
const handlers = new Map();
const disposeBackend = await activateBackend({
  extensionId: "git-chopsticks",
  extensionDir: ROOT,
  dataDir,
  handle(method, fn) {
    handlers.set(method, fn);
  },
});

const SHELL_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>CodexHost — Git Chopsticks Preview</title>
<link rel="stylesheet" href="/web/style.css">
<style>
  :root {
    color-scheme: dark;
    --dsw-alias-bg-layer-1: #16171b;
    --dsw-alias-bg-layer-2: #1c1d22;
    --dsw-alias-border-l1: rgba(255, 255, 255, 0.14);
    --dsw-alias-border-l2: rgba(255, 255, 255, 0.10);
    --dsw-alias-border-l3: rgba(255, 255, 255, 0.08);
    --dsw-alias-label-primary: #eceef2;
    --dsw-alias-label-secondary: #b4b9c4;
    --dsw-alias-label-tertiary: #7e8594;
    --dsw-alias-interactive-bg-hover: rgba(255, 255, 255, 0.08);
    --dsw-specific-menu: rgba(28, 30, 36, 0.96);
    --dsw-menu-backdrop-filter: blur(18px);
    --dsw-elevation-prominent: 0 12px 34px rgba(0, 0, 0, 0.55), 0 0 0 1px rgba(255, 255, 255, 0.1);
    --dsw-radius-lg: 12px;
    --dsw-radius-md: 8px;
    --dsh-content-font-size-secondary: 13px;
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: #121316;
    color: var(--dsw-alias-label-primary);
    font-family: "Segoe UI", -apple-system, BlinkMacSystemFont, "Microsoft YaHei", sans-serif;
  }
  [data-cx-region="app"] {
    display: grid;
    grid-template-columns: 440px 1fr;
    width: 100vw;
    height: 100vh;
  }
  [data-cx-region="conversation"] {
    display: flex;
    flex-direction: column;
    min-width: 0;
    height: 100%;
    background: #141519;
    border-right: 1px solid rgba(255, 255, 255, 0.08);
  }
  .conv-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    height: 44px;
    padding: 0 16px;
    border-bottom: 1px solid rgba(255, 255, 255, 0.07);
    font-size: 13px;
    font-weight: 600;
    color: #d7dce5;
  }
  .conv-body {
    flex: 1;
    padding: 18px 18px 12px;
    display: flex;
    flex-direction: column;
    gap: 14px;
    overflow: hidden;
  }
  .msg-user {
    align-self: flex-end;
    max-width: 85%;
    padding: 9px 13px;
    border-radius: 12px;
    background: #23262e;
    font-size: 13px;
    color: #eceef2;
  }
  .msg-ai {
    align-self: flex-start;
    max-width: 92%;
    padding: 10px 13px;
    border-radius: 12px;
    background: rgba(255, 255, 255, 0.03);
    border: 1px solid rgba(255, 255, 255, 0.07);
    font-size: 12.5px;
    line-height: 1.6;
    color: #c7cdd8;
  }
  .composer-wrap {
    padding: 10px 14px 12px;
    border-top: 1px solid rgba(255, 255, 255, 0.07);
    background: #141519;
  }
  .composer-box {
    border-radius: 12px;
    border: 1px solid rgba(255, 255, 255, 0.12);
    background: #1b1d23;
    padding: 10px 12px;
    color: #6f7787;
    font-size: 13px;
    margin-bottom: 8px;
  }
  [data-cx-region="composer-dock"] {
    display: flex;
    align-items: center;
    gap: 8px;
    min-height: 24px;
  }
  .native-stat {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 1px 8px;
    border-radius: 999px;
    font-size: 12px;
    color: #8c93a3;
    background: rgba(255, 255, 255, 0.04);
    font-variant-numeric: tabular-nums;
  }
  [data-sidebar-right-panel] {
    display: flex;
    flex-direction: column;
    min-width: 0;
    height: 100%;
    background: #1e1e1e;
  }
  [data-dockkit-pane] {
    display: flex;
    flex-direction: column;
    flex: 1;
    min-height: 0;
  }
  [data-dockkit-strip] {
    display: flex;
    align-items: center;
    gap: 6px;
    height: 38px;
    padding: 0 10px;
    background: #18191d;
    border-bottom: 1px solid rgba(255, 255, 255, 0.08);
    flex: none;
  }
  [data-dockkit-tab] {
    display: inline-flex;
    align-items: center;
    height: 26px;
    padding: 0 10px;
    border-radius: 6px;
    background: rgba(255, 255, 255, 0.07);
    color: #d7dce5;
    font-size: 12px;
  }
  [data-dockkit-strip-fill] { flex: 1; }
  .pane-body {
    position: relative;
    flex: 1;
    min-height: 0;
  }
</style>
</head>
<body>
  <div data-cx-region="app">
    <section data-cx-region="conversation">
      <div class="conv-header">
        <span>codex-host · Session</span>
        <span style="font-size:11px;color:#7e8594">Local Workspace</span>
      </div>
      <div class="conv-body">
        <div class="msg-user">帮我看一下最近几次提交的分支合并和改动 Diff</div>
        <div class="msg-ai">已通过 <strong>Git Chopsticks</strong> 打开当前仓库的提交树与最近提交记录。点击左下角 Git 状态胶囊可快速浏览最近 10 条提交并右键复制 Hash / 信息，右侧完整面板支持分支筛选、Pin/Hide、Submodules/Worktrees 导航以及行内展开 Diff。</div>
      </div>
      <div class="composer-wrap">
        <div class="composer-box">发送消息或输入 / 查看命令...</div>
        <div data-composer-dock data-cx-region="composer-dock">
          <span class="native-stat">● 96%</span>
          <span class="native-stat">CH 98.4% · 128 tok/s</span>
        </div>
      </div>
    </section>
    <aside data-sidebar-right-panel data-sidebar-right-open="true">
      <div data-dockkit-pane data-dockkit-pane-active="true">
        <div data-dockkit-strip>
          <div data-dockkit-tab>开始</div>
          <div data-dockkit-strip-fill></div>
        </div>
        <div class="pane-body"></div>
      </div>
    </aside>
  </div>
  <script type="module">
    import { activate } from "/web/index.mjs";
    const controller = new AbortController();
    const api = {
      id: "git-chopsticks",
      apiVersion: 1,
      signal: controller.signal,
      track() {},
      dom: {
        mount(region, position) {
          const parent = document.querySelector(\`[data-cx-region="\${region}"]\`);
          if (!parent) return undefined;
          const container = document.createElement("div");
          if (position === "prepend") parent.prepend(container);
          else parent.append(container);
          return { container, dispose: () => container.remove() };
        },
      },
      session: {
        getActive() {
          return {
            id: "preview-session",
            title: "codex-host",
            cwd: ${JSON.stringify(REPO_SAMPLE)},
            workspaceId: "ws-1",
            isBlank: false,
            isRemote: false,
            running: false,
          };
        },
        onChange() { return () => {}; },
      },
      backend: {
        async invoke(method, params) {
          const res = await fetch("/rpc", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ method, params }),
          });
          return res.json();
        },
      },
    };
    await activate(api);
    window.__PREVIEW_READY__ = true;
  </script>
</body>
</html>`;

const server = createServer(async (req, res) => {
  const url = new URL(req.url || "/", "http://127.0.0.1");
  if (req.method === "POST" && url.pathname === "/rpc") {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const { method, params } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const handler = handlers.get(method);
    const result = handler ? await handler(params) : { ok: false, error: "Unknown method" };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(result));
    return;
  }
  if (url.pathname === "/" || url.pathname === "/index.html") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(SHELL_HTML);
    return;
  }
  const filePath = resolve(ROOT, url.pathname.replace(/^\/+/, ""));
  try {
    const buf = readFileSync(filePath);
    res.writeHead(200, { "content-type": MIME[extname(filePath)] || "application/octet-stream" });
    res.end(buf);
  } catch {
    res.writeHead(404);
    res.end("Not found");
  }
});

await new Promise((r) => server.listen(0, "127.0.0.1", r));
const { port } = server.address();

try {
  const { chromium } = await import(PLAYWRIGHT_ENTRY);
  const browser = await chromium.launch({
    headless: true,
    executablePath: EDGE_PATH,
  });
  try {
    const page = await browser.newPage({
      viewport: { width: 1400, height: 820 },
      deviceScaleFactor: 1,
    });
    await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "networkidle" });
    await page.waitForFunction(() => window.__PREVIEW_READY__ === true);

    // Wait for Composer Git pill to populate, then open right sidebar Git Chopsticks
    await page.waitForSelector(".cxgg-dock-pill", { state: "visible", timeout: 10000 });
    await page.click("[data-cx-git-graph-tab-btn]");
    await page.waitForSelector(".cxgg-web-overlay .cxgg-commit-row[data-hash]", { timeout: 10000 });

    // Select a commit to show the bottom Commit detail + expand first file inline diff if not already open
    const rows = page.locator(".cxgg-web-overlay .cxgg-commit-row[data-hash]");
    await rows.nth(2).click();
    await page.waitForSelector(".cxgg-web-overlay .cxgg-file-row", { timeout: 10000 });
    await page.waitForTimeout(300);
    if ((await page.locator(".cxgg-web-overlay .cxgg-diff-table").count()) === 0) {
      await page.locator(".cxgg-web-overlay .cxgg-file-row").first().click();
      await page.waitForSelector(".cxgg-web-overlay .cxgg-diff-table", { timeout: 5000 }).catch(() => {});
    }

    // Open the Composer Git status pill popover (recent 10 commits) on the left side
    await page.click(".cxgg-dock-pill");
    await page.waitForSelector(".cxgg-dock-panel .cxgg-dock-commit", { timeout: 10000 });
    await page.waitForTimeout(250);

    await page.screenshot({ path: OUT_PATH, type: "png" });
    const size = statSync(OUT_PATH).size;
    console.log(`Captured ${OUT_PATH} (${size} bytes, ${(size / 1024).toFixed(1)} KiB)`);
    if (size > 512 * 1024) {
      throw new Error(`Preview exceeds 512 KiB limit: ${size} bytes`);
    }
  } finally {
    await browser.close();
  }
} finally {
  server.close();
  disposeBackend?.();
  rmSync(dataDir, { recursive: true, force: true });
}
