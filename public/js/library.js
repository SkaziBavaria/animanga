import { api, toast } from './api.js';
import { refreshSearchResults } from './discover.js';
import { els } from './dom.js';
import { state } from './state.js';
import { sequelAlertCard, showCard } from './shows.js';
import {
  escapeHtml,
  hasNewEpisodeToContinue,
  hasStarted,
  isCompleted,
  matchesLibraryQuery,
  presentAnimeCard,
  progressRatio,
  compareByName,
  compareNewestActivity,
} from './util.js';

function isArchived(show) {
  return Boolean(show?.archived);
}

function sequelAlerts(shows) {
  const tracked = new Set(shows.filter((show) => show.tracked !== false)
    .flatMap((show) => [show.id, show.providerId, show.hianimeId])
    .filter(Boolean)
    .map(String));
  const seen = new Set();
  return shows.flatMap((source) => {
    if (source.sequelAlertsMuted) return [];
    const sequel = source.nextSeason;
    const id = String(sequel?.id || '');
    if (!id || tracked.has(id) || source.dismissedNextSeasonId === id || seen.has(id)) return [];
    seen.add(id);
    return [{ source, sequel: { ...sequel, mode: sequel.mode || source.mode || state.settings?.mode || 'sub' } }];
  });
}

function filterLibrary(shows) {
  return shows.filter((show) => {
    if (state.libraryFilter === 'archived') return isArchived(show);
    if (state.libraryFilter === 'all') return true;
    if (isArchived(show)) return false;
    if (state.libraryFilter === 'continue') return hasStarted(show) && hasNewEpisodeToContinue(show);
    if (state.libraryFilter === 'caughtup') return isCompleted(show);
    if (state.libraryFilter === 'notstarted') return !hasStarted(show);
    return true;
  }).filter((show) => matchesLibraryQuery(show, state.libraryQuery));
}

function positionTimesForShow(showId) {
  return Object.values(state.positions || {})
    .filter((entry) => entry.showId === showId)
    .map((entry) => entry.updatedAt);
}

function sortShows(sort) {
  return (a, b) => {
    if (sort === 'az') return compareByName(a, b);
    if (sort === 'recent') return compareNewestActivity(a, b, (item) => positionTimesForShow(item.id));
    if (sort === 'progress') {
      const diff = progressRatio(b) - progressRatio(a);
      return diff || compareByName(a, b);
    }
    const diff = (Number(b.newCount) || 0) - (Number(a.newCount) || 0);
    return diff || compareByName(a, b);
  };
}

export function renderLibrary() {
  state.sequelAlerts = sequelAlerts(state.library);
  const sequelOption = els.libraryFilter.querySelector('option[value="sequels"]');
  if (sequelOption) sequelOption.textContent = `Sequels found (${state.sequelAlerts.length})`;
  const activeCount = state.library.filter((show) => !isArchived(show)).length;
  els.libraryCount.textContent = state.libraryFilter === 'sequels'
    ? state.sequelAlerts.length
    : state.libraryFilter === 'archived'
    ? state.library.filter(isArchived).length
    : state.libraryFilter === 'all'
      ? state.library.length
      : activeCount;
  if (!state.library.length) {
    els.libraryList.innerHTML = '<div class="empty empty-action"><span>Your library is empty.</span><button class="small-button secondary" data-action="open-discover" type="button">Find anime</button></div>';
    return;
  }

  if (state.libraryFilter === 'sequels') {
    const alerts = state.sequelAlerts.filter(({ source, sequel }) => matchesLibraryQuery({
      ...sequel,
      title: `${sequel.title || sequel.name || ''} ${source.title || source.name || ''}`,
    }, state.libraryQuery));
    els.libraryList.innerHTML = alerts.length
      ? alerts.map(sequelAlertCard).join('')
      : `<div class="empty">${String(state.libraryQuery || '').trim() ? 'No sequels match this search.' : 'No new sequels found.'}</div>`;
    return;
  }

  if (state.libraryFilter === 'hidden-sequels') {
    const hidden = state.library.filter((show) => show.sequelAlertsMuted || show.dismissedNextSeasonId);
    els.libraryCount.textContent = hidden.length;
    els.libraryList.innerHTML = hidden.length ? hidden.map((show) => {
      const title = show.name || show.title || 'Untitled series';
      const dismissed = show.dismissedNextSeasonId
        ? `<button class="secondary" data-action="restore-sequel" data-source-id="${escapeHtml(show.id)}">Restore dismissed sequel</button>` : '';
      const muted = show.sequelAlertsMuted
        ? `<button class="secondary" data-action="resume-sequels" data-source-id="${escapeHtml(show.id)}">Resume sequel alerts</button>` : '';
      return `<article class="show-card" data-id="${escapeHtml(show.id)}" data-source="library"><div class="show-main"><div class="show-title">${escapeHtml(title)}</div><div class="show-meta"><span class="pill">${show.sequelAlertsMuted ? 'Alerts stopped' : 'Sequel dismissed'}</span></div></div><div class="card-actions">${dismissed}${muted}</div></article>`;
    }).join('') : '<div class="empty">No hidden sequel alerts.</div>';
    return;
  }

  const shows = filterLibrary(state.library).sort(sortShows(state.librarySort));
  const emptyLabel = String(state.libraryQuery || '').trim()
    ? 'No shows match this search.'
    : 'No shows match this filter.';
  els.libraryList.innerHTML = shows.length
    ? shows.map((show) => showCard(show, 'library')).join('')
    : `<div class="empty">${emptyLabel}</div>`;
}

export function refreshAnimeCards() {
  renderLibrary();
  refreshSearchResults();
}

/** Patch every in-memory copy of a show and recompute card fields. */
export function syncAnimeShow(partial) {
  if (!partial?.id) return null;
  const presented = presentAnimeCard(partial);
  for (const show of state.library) {
    if (show.id === presented.id) Object.assign(show, presented);
  }
  for (const show of state.searchResults) {
    if (show.id === presented.id) Object.assign(show, presented);
  }
  if (state.activeShow?.id === presented.id) Object.assign(state.activeShow, presented);
  return presented;
}

export async function loadLibrary(refresh = false) {
  els.refreshBtn.disabled = true;
  els.refreshBtn.textContent = '…';
  try {
    const data = await api(`/api/library${refresh ? '?refresh=1' : ''}`, { background: !refresh });
    state.library = (data.shows || []).map((show) => presentAnimeCard(show));
    refreshAnimeCards();
    if (refresh) toast('Library updated');
  } finally {
    els.refreshBtn.disabled = false;
    els.refreshBtn.textContent = '↻';
  }
}

export async function trackShow(show) {
  toast('Adding to library...');
  await api('/api/track', { method: 'POST', body: JSON.stringify({ ...show, tracked: true }) });
  toast('Anime tracked');
  await loadLibrary(false);
}

export async function removeShow(show) {
  const name = show.name || show.title || 'this anime';
  const ok = window.confirm(`Remove "${name}" from your library?\n\nYou can add it again from Search > Track.`);
  if (!ok) return;
  await api(`/api/shows/${encodeURIComponent(show.id)}`, { method: 'DELETE' });
  toast('Removed from library');
  await loadLibrary(false);
}

export async function matchCatalogTitle(show) {
  const query = window.prompt('Search the catalog for this title:', show.name || show.title || '');
  if (!query?.trim()) return;
  const data = await api(`/api/catalog/search?q=${encodeURIComponent(query.trim())}`);
  const results = data.results || [];
  if (!results.length) throw new Error('No catalog matches found');
  const choices = results.slice(0, 10).map((item, index) => `${index + 1}. ${item.name || item.title} (${item.id})`).join('\n');
  const answer = window.prompt(`Choose the correct result by number:\n\n${choices}`);
  const selected = results[Number(answer) - 1];
  if (!selected) return;
  const updated = await api(`/api/shows/${encodeURIComponent(show.id)}/catalog`, {
    method: 'POST',
    body: JSON.stringify({ providerId: selected.id, query: query.trim() }),
  });
  syncAnimeShow(updated.show || {});
  renderLibrary();
  toast('Catalog match saved');
}

export async function setShowArchived(show, archived) {
  const data = await api(`/api/shows/${encodeURIComponent(show.id)}`, {
    method: 'PATCH',
    body: JSON.stringify({ archived: Boolean(archived) }),
  });
  syncAnimeShow({ ...show, ...(data.show || {}), id: show.id, archived: Boolean(archived) });
  refreshAnimeCards();
  toast(archived ? 'Archived' : 'Moved back to active library');
}

export async function dismissSequel(sourceId, sequelId) {
  const data = await api(`/api/shows/${encodeURIComponent(sourceId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ dismissedNextSeasonId: sequelId }),
  });
  const source = state.library.find((show) => show.id === sourceId);
  if (source) Object.assign(source, data.show || {}, { dismissedNextSeasonId: sequelId });
  renderLibrary();
  toast('Sequel dismissed', { actionLabel: 'Undo', onAction: () => restoreSequel(sourceId) });
}

export async function restoreSequel(sourceId, notify = true) {
  const data = await api(`/api/shows/${encodeURIComponent(sourceId)}`, {
    method: 'PATCH', body: JSON.stringify({ dismissedNextSeasonId: '' }),
  });
  const source = state.library.find((show) => show.id === sourceId);
  if (source) Object.assign(source, data.show || {}, { dismissedNextSeasonId: '' });
  renderLibrary();
  if (notify) toast('Sequel restored');
}

export async function setSequelAlertsMuted(sourceId, muted) {
  const data = await api(`/api/shows/${encodeURIComponent(sourceId)}`, {
    method: 'PATCH', body: JSON.stringify({ sequelAlertsMuted: Boolean(muted) }),
  });
  const source = state.library.find((show) => show.id === sourceId);
  if (source) Object.assign(source, data.show || {}, { sequelAlertsMuted: Boolean(muted) });
  renderLibrary();
  toast(muted ? 'Sequel alerts stopped' : 'Sequel alerts resumed', muted ? {
    actionLabel: 'Undo', onAction: () => setSequelAlertsMuted(sourceId, false),
  } : {});
}

export async function updateShowMode(show, mode) {
  const previous = show.mode || state.settings?.mode || 'sub';
  // Update every in-memory copy before awaiting persistence so an immediate
  // Play action uses the mode the user just selected.
  syncAnimeShow({ ...show, mode });
  refreshAnimeCards();
  try {
    const data = await api(`/api/shows/${encodeURIComponent(show.id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ mode }),
    });
    // Keep known metadata if the API returns only a partial show payload.
    syncAnimeShow({ ...show, ...(data.show || {}), id: show.id, mode });
    refreshAnimeCards();
    toast(`Using ${String(mode).toUpperCase()} for ${show.name || show.title}`);
  } catch (error) {
    syncAnimeShow({ ...show, mode: previous });
    refreshAnimeCards();
    throw error;
  }
}

export async function loadSettings() {
  state.settings = await api('/api/settings');
  for (const [key, value] of Object.entries(state.settings)) {
    const field = els.settingsForm.elements[key];
    if (!field) continue;
    if (field.type === 'checkbox') field.checked = Boolean(value);
    else field.value = value;
  }
}
