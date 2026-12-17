/**
 * @file src/scripts/refresh-people.ts
 * @purpose Revalidate the People directory and profiles when opened or revisited.
 * @maintain Keep this scoped to static People routes and preserve the offline page on request failure.
 */
const directory = '/people/';
let refreshing = false;

async function refreshPeople() {
  if (refreshing) return;
  const current = document.querySelector<HTMLElement>('main#main');
  if (!current) return;

  refreshing = true;
  try {
    const path = window.location.pathname;
    const response = await fetch(path, { cache: 'reload', signal: AbortSignal.timeout(8000) });

    if ((response.status === 404 || response.status === 410) && path !== directory) {
      window.location.replace(directory);
      return;
    }
    if (!response.ok || window.location.pathname !== path) return;

    const latest = new DOMParser().parseFromString(await response.text(), 'text/html');
    const updated = latest.querySelector('main#main');
    if (!updated || current.isEqualNode(updated)) return;

    const restoreFocus = current.contains(document.activeElement);
    current.replaceChildren(...updated.childNodes);
    document.title = latest.title;
    if (restoreFocus) current.focus({ preventScroll: true });
  } catch {
    // The existing static page remains usable when the network is unavailable.
  } finally {
    refreshing = false;
  }
}

window.addEventListener('pageshow', refreshPeople);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') void refreshPeople();
});
