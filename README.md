# Git Chopsticks (`git-chopsticks` / Git 筷子) — CodexHost v2 Extension

Fork-inspired **Git Commit Graph**, **Inline Commit Diff**, **Working Tree Changes**, **Submodules/Worktrees Navigation**, and **Composer Git Status Pill** for CodexHost (`manifestVersion: 2`), supporting both **Web** and **Desktop**.

## Features

- **Composer Status Pill & Recent 10 Commits Popover (`web`)**: Displays `[branch* ↓↑]` directly beside the Composer dock; click to inspect the latest 10 commits (with right-click menu to copy full SHA, short SHA, commit info, subject, or branch name) or open the full Git tree in the right sidebar with one click.
- **Fork-Inspired Three-Pane Layout (`page` + `web`)**:
  - **Left Sidebar**: Auto-collapses into a slide-out drawer on narrow panes (`<680px`); includes `Local Changes (N)`, `All Commits`, filter box, **Worktrees**, collapsible **Branches / Remotes** trees with **`Pin / Filter / Hide`** actions, **Tags**, **Stashes**, and **Submodules**.
  - **Commit Graph**: Compact multi-lane SVG graph with vivid light/dark lane colors, author avatar badges, 7-char SHA, dates, uncommitted changes virtual row, literal message/author/hash search, and keyboard navigation (`↑`/`↓`/`Esc`).
  - **Commit & Changes Detail**: Author/Committer header, clickable parent links with back history, inline expandable file diffs with `Expand All / Collapse All`, and read-only Staged / Unstaged / Untracked diffs.
- **VS Code Dark+ / Light+ Palette**: Classic VS Code interface colors in both dark and light modes while keeping distinct 8-color branch graph lanes.
- **Multi-Repo Parent Workspace Discovery**: Automatically discovers child Git repositories and worktrees when opened in a multi-repo parent folder.

## Build, Test & Hot-Reload

```bash
npm run assets      # Generate assets/icon.png & assets/preview.png
npm run build       # Pack dist/git-chopsticks-1.0.2.zip (manifest.json at ZIP root)
npm test            # Run 29 backend, UI, and manifest tests
npm run hot-reload  # Hot-update into running local CodexHost Runtime
```

## Install

1. Download `git-chopsticks-1.0.2.zip` from [GitHub Releases](https://github.com/biground/codexhost-plugin-git-chopsticks/releases) (or import directly via GitHub `biground/codexhost-plugin-git-chopsticks` in CodexHost).
2. In CodexHost Web **Plugins → Import** (or Desktop **Settings → Plugins → Import**), import the `.zip` or GitHub repository and enable **Git Chopsticks**.
