import { mountGitGraphView } from "../shared/git-view.mjs";

export async function mount(root, api) {
  let state = { activeCwd: null, recentRepos: [] };
  try {
    state = (await api.backend.invoke("git.getState")) || state;
  } catch {
    // Ignore initial state read failure
  }
  if (api.signal.aborted) return;

  const view = mountGitGraphView(root, {
    invoke: (method, params) => api.backend.invoke(method, params),
    getLocale: () => api.locale,
    signal: api.signal,
    initialCwd: state.activeCwd,
    showRepoPicker: true,
  });
  view.setRecentRepos(state.recentRepos || []);

  const stopLocale = api.onLocaleChange(() => view.rerender());

  return () => {
    stopLocale();
    view.dispose();
    root.replaceChildren();
  };
}
