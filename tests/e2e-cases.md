# Git Graph (`git-graph`) 端到端体验与功能测试用例

测试目标目录：`C:\Users\cyt4b\Documents\WorkSpace\AAABiground\20261110-codex-host\codexhost-git-graph`
参考真实大仓库：`C:\Users\cyt4b\Documents\WorkSpace\AAABiground\20261110-codex-host\codex-host`（多提交、多分支、多 tag）

---

## 组 A：右侧栏入口、布局与交互体验（Web）

- **TC-A1（入口注入与视觉融合）**：检查 `web/index.mjs` 与 `web/style.css` 对 `[data-sidebar-right-guide]` 的注入逻辑与样式，核实与原生「工作区文件」「新建终端」「浏览器」卡片的宽度、圆角、字号、配色、浅色/深色主题融合度。
- **TC-A2（非开始页打开与快捷键）**：当右侧栏已经打开「工作区文件」或「终端」（即 `[data-sidebar-right-guide]` 不在 DOM 中）时，按 `Ctrl + Alt + G` 是否能打开 Git 提交树？有无常驻入口可一键打开/切回？
- **TC-A3（覆盖层生命周期与宿主冲突）**：打开 Git 提交树后，右侧栏顶部 Tab 栏/分屏/关闭按钮是否被遮挡？在右侧栏切换 Tab、缩放窗口、或禁用/卸载插件时，覆盖层和样式是否干净卸载、无 DOM 残留？
- **TC-A4（窄屏/侧栏响应式适配）**：在 340px–480px 窄右侧栏宽度下，顶部工具栏、提交行（SVG 泳道 + Ref 徽章 + Subject + 作者/时间/Hash）、Commit 详情与 Diff 视图是否出现严重挤压、截断、重叠或横向溢出？

## 组 B：提交树渲染、交互流畅度与 Diff 体验

- **TC-B1（滚动位置与局部更新）**：列表滚动到第 40 条后点击某条 Commit、点击刷新、或在详情区点击「自动换行」「复制 Hash」时，提交列表与 Diff 视图的 `scrollTop` 是否会意外重置回顶部？
- **TC-B2（搜索与中文输入法 IME）**：在搜索框连续输入或使用中文输入法组合输入时，整树重绘是否会导致失焦、吞字或中断 IME？搜索结果高亮与清空体验如何？
- **TC-B3（多泳道 SVG 拓扑正确性）**：对真实复杂仓库（`codex-host`）及构造的章鱼合并、长支线、独立根提交、Detached HEAD 进行测试，验证泳道是否过多撑爆行宽、连线是否错位、合并节点/HEAD 是否清晰。
- **TC-B4（Commit 详情与 Diff 体验）**：上下分栏是否支持拖拽调节比例？点击父提交 Hash 能否跳转定位？多文件列表与 Diff 展示（重命名文件、二进制文件、空 Diff、大文件截断、深浅主题配色对比度）是否易读？

## 组 C：工作区变更、跨端独立页与边界场景

- **TC-C1（工作区变更只读浏览）**：在含 Staged、Unstaged、Untracked、已删除、重命名、含空格/中文路径文件的仓库中，测试 `Changes` 标签页分组、状态徽标、点击预览 Diff 及刷新后选中态保持。
- **TC-C2（独立 `page` 跨端体验）**：测试 `page/index.mjs` + `page/style.css` 在 Shadow DOM 下的浅色/深色 `--cx-page-*` 主题渲染、最近仓库切换、手动输入路径、空仓库（`git init` 0 commits）、非 Git 目录、不存在目录的报错与恢复体验。
- **TC-C3（性能与安全边界）**：测试大仓库加载延迟、重复快速点击/筛选时的竞态取消、路径穿越拦截、非法 Hash 拦截、中文路径（`core.quotepath=false` 问题！git 默认对非 ASCII 文件名做八进制转义，需重点排查！）。
