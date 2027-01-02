import {
  FALLBACK_CATALOG, STORAGE_KEY, UI_STATE_KEY, DESKTOP_BREAKPOINT, PHONE_MAX_SHORT_EDGE,
  CHAMBER_TYPES, THEMES, ARIA_CUES, AUDIO_MANIFEST_URL
} from './config.js';
import {
  DB, catalogLoadedFromServer, loadedActsCache, actLoadStates, audioManifestCache, themeTransitionTimer, mobileSheetScrollY,
  savedUI, state, expandedHiddenBlocks, actExpandState, chamberState, activeAudio,
  loadJSON, saveJSON, persistUI, isChamberSelectionMode, getEffectiveChamberView, persistChamberState,
  setDB, setCatalogLoadedFromServer, setActiveAudio, setThemeTransitionTimer, setMobileSheetScrollY
} from './state.js';
import { requestBack, noteNavigation, syncNavSnapshot, pushOverlay, resetToHome } from './nav-history.js';
import { collectPhraseItems } from './phrase-cards.js';
import { parseModuleMarkdown } from './module-parser.js';
import { diffModules } from './module-diff.js';
import { renderHome, bindHomeEvents, recordRecent, openHome, getRecent, syncHomeThemeButton } from './home.js';
import {
  listLocalModuleRecords,
  putLocalModuleRecord,
  deleteLocalModuleRecord
} from './local-store.js';
import {
  listDownloadSummaries,
  getDownloadedActData,
  putDownloadedWork,
  deleteDownloadedWork
} from './download-store.js';

const localModuleEntries = new Map();
let localStoreError = '';
let localImportBusy = false;
let localDialogActiveFinish = null;
let localImportDrawerOpen = false;
let localCardMenuOpenId = '';
let localLibraryGlobalEventsBound = false;
let workMenuOpenId = '';
let workMenuGlobalEventsBound = false;
let chamberRowMenuKey = '';
let chamberRowMenuGlobalEventsBound = false;
let chamberRowQuickAdd = false;

// Завантажені публічні твори: у пам'яті тримаємо лише короткі знімки,
// файли дій читаємо з IndexedDB тоді, коли твір реально відкривають.
const downloadedWorks = new Map();
const downloadJobs = new Map();
let downloadStoreError = '';

export function getLocalStoreError() {
  return localStoreError;
}

export function getDownloadStoreError() {
  return downloadStoreError;
}

export function getDownloadedEntries() {
  return Array.from(downloadedWorks.values());
}

export function getDownloadedSummary(workId) {
  return downloadedWorks.get(workId) || null;
}

export function isWorkDownloaded(workId) {
  return downloadedWorks.has(workId);
}

export function isDownloadJobActive(workId) {
  return downloadJobs.has(workId);
}

export function isInLibrary(work) {
  return Boolean(work && (work.local || downloadedWorks.has(work.id)));
}

export function getLocalModuleEntries() {
  return Array.from(localModuleEntries.values());
}

function stripLocalWorksFromRuntime() {
  const previous = (DB.operas || []).filter(work => work && work.local);
  previous.forEach(work => {
    (work.acts || []).forEach(act => {
      if (!act || !act.file) return;
      loadedActsCache.delete(act.file);
      actLoadStates.delete(act.file);
    });
  });
  DB.operas = (DB.operas || []).filter(work => !(work && work.local));
}

export async function loadLocalModules() {
  stripLocalWorksFromRuntime();
  localModuleEntries.clear();
  localStoreError = '';
  let records = [];
  try {
    records = await listLocalModuleRecords();
  } catch (error) {
    localStoreError = (error && error.message) || 'Не вдалося відкрити локальну бібліотеку.';
    return;
  }
  records.forEach(record => {
    const parsed = parseModuleMarkdown(record.source);
    if (!parsed.ok || !parsed.module || !parsed.work) {
      console.warn('Локальний модуль пропущено через помилки:', record.id, parsed.errors);
      return;
    }
    localModuleEntries.set(record.id, { record, parsed: { ...parsed, module: parsed.module, work: parsed.work } });
    if (!Array.isArray(DB.operas)) DB.operas = [];
    DB.operas.push(parsed.work);
    parsed.actsData.forEach(({ file, actData }) => {
      loadedActsCache.set(file, actData);
      actLoadStates.set(file, { status: 'loaded', error: '', promise: null });
    });
  });
}

/** Знімок публічних метаданих без внутрішніх позначок читалки. */
function publicWorkSnapshot(work) {
  if (!work || typeof work !== 'object') return null;
  const snapshot = JSON.parse(JSON.stringify(work));
  delete snapshot.__downloadedOnly;
  delete snapshot.local;
  return snapshot;
}

function workSignature(work) {
  const snapshot = publicWorkSnapshot(work);
  return snapshot ? JSON.stringify(snapshot) : '';
}

function stripDownloadedSnapshotWorks() {
  if (!Array.isArray(DB.operas)) return;
  DB.operas = DB.operas.filter(work => !(work && work.__downloadedOnly));
}

/**
 * Читає лише короткі записи про завантажені твори. Самі файли дій
 * лишаються в IndexedDB і підвантажуються в пам'ять під час відкриття.
 */
export async function loadDownloads() {
  stripDownloadedSnapshotWorks();
  downloadedWorks.clear();
  downloadStoreError = '';
  let summaries = [];
  try {
    summaries = await listDownloadSummaries();
  } catch (error) {
    downloadStoreError = (error && error.message) || 'Не вдалося відкрити сховище завантажень.';
    return;
  }
  summaries.forEach(summary => {
    if (!summary || !summary.id) return;
    downloadedWorks.set(summary.id, summary);
    // Якщо каталог не завантажився (офлайн-фолбек), збережений знімок
    // метаданих усе одно дає змогу відкрити завантажений твір.
    if (summary.work && !getWorkById(summary.id)) {
      if (!Array.isArray(DB.operas)) DB.operas = [];
      DB.operas.push({ ...publicWorkSnapshot(summary.work), __downloadedOnly: true });
    }
  });
}

export function isDownloadStale(workId) {
  const summary = downloadedWorks.get(workId);
  const work = getWorkById(workId);
  if (!summary || !work || work.__downloadedOnly) return false;
  return Boolean(summary.signature) && summary.signature !== workSignature(work);
}

function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value <= 0) return '0 КБ';
  if (value >= 1024 * 1024) {
    return `${(value / (1024 * 1024)).toFixed(1).replace('.', ',')} МБ`;
  }
  return `${Math.max(1, Math.round(value / 1024))} КБ`;
}

function downloadNoteText(workId) {
  const work = getWorkById(workId);
  if (work && work.local) return 'Локальний модуль';
  const summary = downloadedWorks.get(workId);
  if (summary) {
    return `Офлайн · ${formatBytes(summary.bytes)}${isDownloadStale(workId) ? ' · є оновлення' : ''}`;
  }
  return 'Читання онлайн';
}

function renderCatalogAvailabilityBadge(work) {
  if (!work) return '';
  if (work.local) {
    return '<span class="text-[10px] px-2 py-0.5 rounded bg-accentSoft text-accent border border-accent/20 font-bold uppercase">Локальний</span>';
  }
  if (isWorkDownloaded(work.id)) {
    return `<span class="text-[10px] px-2 py-0.5 rounded bg-accentSoft text-accent border border-accent/20 font-bold uppercase" data-downloaded-badge="${escapeHTML(work.id)}">Завантажений</span>`;
  }
  return '';
}

export function refreshDownloadControls(workId) {
  document.querySelectorAll('[data-download-note]').forEach(note => {
    if (note.dataset.downloadNote === workId) note.textContent = downloadNoteText(workId);
  });
  const work = getWorkById(workId);
  document.querySelectorAll('[data-catalog-badge]').forEach(slot => {
    if (slot.dataset.catalogBadge === workId) slot.innerHTML = renderCatalogAvailabilityBadge(work);
  });
  document.querySelectorAll('[data-download-menu-action]').forEach(item => {
    if (item.dataset.downloadMenuAction !== workId) return;
    const info = getDownloadMenuItemState(workId);
    item.dataset.downloadMenuState = info.state;
    item.disabled = info.disabled;
    item.setAttribute('aria-busy', String(info.busy));
    item.classList.toggle('work-menu-item--danger', info.danger);
    item.innerHTML = renderDownloadMenuItemContent(info);
  });
}

function renderDownloadNote(work) {
  if (!work || work.local) return '<span class="text-[11px] text-muted">Локальний модуль</span>';
  return `<span class="text-[11px] text-muted" data-download-note="${escapeHTML(work.id)}">${escapeHTML(downloadNoteText(work.id))}</span>`;
}

function getDownloadMenuItemState(workId) {
  if (downloadJobs.has(workId)) {
    return {
      state: 'downloading',
      disabled: true,
      busy: true,
      danger: false,
      label: 'Завантаження…',
      content: '<span class="download-spinner" aria-hidden="true"></span>'
    };
  }
  if (downloadedWorks.has(workId)) {
    if (isDownloadStale(workId)) {
      return {
        state: 'downloaded',
        disabled: false,
        busy: false,
        danger: false,
        label: 'Оновити завантаження',
        content: renderLocalIcon('refresh', 'w-[17px] h-[17px]')
      };
    }
    return {
      state: 'downloaded',
      disabled: false,
      busy: false,
      danger: true,
      label: 'Видалити із завантажень',
      content: renderLocalIcon('trash', 'w-[17px] h-[17px]')
    };
  }
  return {
    state: 'idle',
    disabled: false,
    busy: false,
    danger: false,
    label: 'Завантажити офлайн',
    content: renderLocalIcon('download', 'w-[17px] h-[17px]')
  };
}

function renderDownloadMenuItemContent(info) {
  return `${info.content}<span data-download-menu-label>${escapeHTML(info.label)}</span>`;
}

function renderWorkMenu(work, variant = 'inline') {
  if (!work || work.local) return '';
  const id = escapeHTML(work.id);
  const title = getOperaTitle(work);
  const open = workMenuOpenId === work.id;
  const info = getDownloadMenuItemState(work.id);
  return `
    <div class="work-menu${variant === 'card' ? ' work-menu--card' : ''}">
      <button type="button" id="work-menu-toggle-${id}" data-work-menu-toggle="${id}" class="work-menu-toggle"
        aria-label="Більше дій для твору «${escapeHTML(title)}»" title="Більше дій" aria-haspopup="menu"
        aria-expanded="${open}" aria-controls="work-menu-${id}">${renderLocalIcon('more', 'w-5 h-5')}</button>
      <div id="work-menu-${id}" class="work-menu-panel" data-work-menu="${id}" role="menu"
        aria-labelledby="work-menu-toggle-${id}" ${open ? '' : 'hidden'}>
        <button type="button" role="menuitem" data-download-menu-action="${id}" data-download-menu-state="${info.state}"
          aria-busy="${info.busy}" class="work-menu-item${info.danger ? ' work-menu-item--danger' : ''}"${info.disabled ? ' disabled' : ''}>
          ${renderDownloadMenuItemContent(info)}
        </button>
      </div>
    </div>
  `;
}

async function purgeCachedWorkUrls(files) {
  if (typeof caches === 'undefined' || !files || !files.length) return;
  try {
    const urls = files.map(file => new URL(file, window.location.href).href);
    const keys = await caches.keys();
    await Promise.all(keys.map(async key => {
      try {
        const cache = await caches.open(key);
        await Promise.all(urls.map(url => cache.delete(url)));
      } catch (error) {}
    }));
  } catch (error) {}
}

export async function downloadPublicWork(workId, options = {}) {
  const work = getWorkById(workId);
  if (!work || work.local) return false;
  if (downloadJobs.has(workId)) return false;
  const files = (work.acts || []).map(act => act && act.file).filter(Boolean);
  if (!files.length) {
    showToast('У цього твору ще немає файлів дій для завантаження.');
    return false;
  }
  const wasDownloaded = downloadedWorks.has(workId);
  const job = { total: files.length, done: 0 };
  downloadJobs.set(workId, job);
  refreshDownloadControls(workId);
  try {
    const loaded = await Promise.all(files.map(async file => {
      const res = await fetch(file, { cache: 'no-cache' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (!data || !Array.isArray(data.scenes)) throw new Error('Некоректний формат файлу дії');
      job.done += 1;
      refreshDownloadControls(workId);
      return { file, data };
    }));
    const snapshot = publicWorkSnapshot(work);
    const bytes = loaded.reduce((sum, item) => {
      try { return sum + new Blob([JSON.stringify(item.data)]).size; } catch (error) { return sum; }
    }, 0);
    const summary = await putDownloadedWork({
      id: workId,
      work: snapshot,
      files,
      acts: loaded,
      bytes,
      signature: workSignature(work),
      downloadedAt: Date.now()
    });
    downloadedWorks.set(workId, summary);
    loaded.forEach(({ file, data }) => {
      loadedActsCache.set(file, data);
      actLoadStates.set(file, { status: 'loaded', error: '', promise: null });
    });
    showToast(wasDownloaded || options.updated
      ? `«${getOperaTitle(work)}» оновлено для читання офлайн.`
      : `«${getOperaTitle(work)}» завантажено для читання офлайн.`);
    return true;
  } catch (error) {
    console.warn('Не вдалося завантажити твір:', workId, error);
    const quota = error && (error.name === 'QuotaExceededError' || /quota/i.test(String(error.message || '')));
    showToast(quota
      ? 'Не вдалося зберегти твір: на пристрої бракує місця.'
      : `Не вдалося завантажити «${getOperaTitle(work)}». Перевірте з’єднання й спробуйте ще раз.`);
    return false;
  } finally {
    downloadJobs.delete(workId);
    refreshDownloadControls(workId);
    if (state.screen === 'catalog' && state.catalogSection === 'local') {
      render();
    }
  }
}

async function removeDownloadedWork(workId) {
  const summary = downloadedWorks.get(workId);
  const work = getWorkById(workId) || (summary && summary.work);
  if (!summary) return false;
  const title = work ? getOperaTitle(work) : workId;
  const files = (summary.files || []).slice();
  try {
    await deleteDownloadedWork(workId);
  } catch (error) {
    console.warn('Не вдалося видалити завантаження:', workId, error);
    showToast('Не вдалося видалити твір із завантажень. Спробуйте ще раз.');
    return false;
  }
  downloadedWorks.delete(workId);
  files.forEach(file => {
    loadedActsCache.delete(file);
    actLoadStates.delete(file);
  });
  if (state.selectedOperaId === workId || state.selectedChamberId === workId) {
    state.currentLoadedAct = null;
  }
  // Твір, який існував лише як офлайн-знімок, прибираємо з каталогу в пам'яті.
  if (Array.isArray(DB.operas)) {
    DB.operas = DB.operas.filter(item => !(item && item.id === workId && item.__downloadedOnly));
  }
  await purgeCachedWorkUrls(files);
  showToast(`«${title}» видалено із завантажень.`);
  return true;
}

async function confirmAndRemoveDownload(workId) {
  const summary = downloadedWorks.get(workId);
  const work = getWorkById(workId) || (summary && summary.work);
  if (!summary || !work) return false;
  const confirmed = await showLocalConfirm({
    title: `Видалити «${getOperaTitle(work)}» із завантажень?`,
    bodyHtml: `
      <p>Текст твору буде прибрано з цього пристрою. Він залишиться в каталозі — його можна завантажити знову, коли буде інтернет.</p>
      <p class="text-xs text-muted">Прогрес навчання, партії та локальні модулі не зміняться.</p>
    `,
    confirmLabel: 'Видалити',
    cancelLabel: 'Скасувати',
    confirmVariant: 'danger'
  });
  if (!confirmed) return false;
  const removed = await removeDownloadedWork(workId);
  if (!removed) return false;
  if (state.screen === 'catalog' && state.catalogSection === 'local') {
    render();
  } else {
    refreshDownloadControls(workId);
  }
  return true;
}

async function handleDownloadToggle(workId) {
  if (!workId || downloadJobs.has(workId)) return;
  if (downloadedWorks.has(workId)) {
    if (isDownloadStale(workId)) {
      await downloadPublicWork(workId, { updated: true });
      return;
    }
    await confirmAndRemoveDownload(workId);
    return;
  }
  await downloadPublicWork(workId);
}

function setWorkMenuOpen(id) {
  workMenuOpenId = id || '';
  document.querySelectorAll('[data-work-menu-toggle]').forEach(toggle => {
    const isOpen = toggle.dataset.workMenuToggle === workMenuOpenId;
    toggle.setAttribute('aria-expanded', String(isOpen));
    const menuId = toggle.getAttribute('aria-controls');
    const menu = menuId ? document.getElementById(menuId) : null;
    if (menu) menu.hidden = !isOpen;
  });
}

function closeWorkMenu({ restoreFocus = false } = {}) {
  if (!workMenuOpenId) return;
  const id = workMenuOpenId;
  setWorkMenuOpen('');
  if (restoreFocus) {
    const toggle = document.getElementById(`work-menu-toggle-${id}`);
    if (toggle) toggle.focus({ preventScroll: true });
  }
}

function bindWorkMenuControls() {
  if (!workMenuGlobalEventsBound) {
    workMenuGlobalEventsBound = true;
    document.addEventListener('click', event => {
      if (!workMenuOpenId) return;
      const target = event.target instanceof Element ? event.target : null;
      if (target && target.closest('[data-work-menu], [data-work-menu-toggle]')) return;
      closeWorkMenu();
    });
    // Capture phase: меню має закрити Esc раніше за глобальний обробник
    // навігації в app.js, інакше Esc сприйметься як «назад» по історії.
    document.addEventListener('keydown', event => {
      if (event.key !== 'Escape' || !workMenuOpenId || event.defaultPrevented) return;
      event.preventDefault();
      closeWorkMenu({ restoreFocus: true });
    }, true);
  }
  document.querySelectorAll('[data-work-menu-toggle]').forEach(btn => {
    if (btn.dataset.workMenuBound === '1') return;
    btn.dataset.workMenuBound = '1';
    btn.addEventListener('click', event => {
      event.stopPropagation();
      const id = btn.dataset.workMenuToggle || '';
      if (workMenuOpenId === id) {
        closeWorkMenu();
        return;
      }
      setWorkMenuOpen(id);
    });
    btn.addEventListener('keydown', event => {
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
      const id = btn.dataset.workMenuToggle || '';
      if (workMenuOpenId !== id) setWorkMenuOpen(id);
      const menu = btn.closest('.work-menu')?.querySelector('[data-work-menu]');
      const items = menu ? Array.from(menu.querySelectorAll('[role="menuitem"]:not(:disabled)')) : [];
      const target = event.key === 'ArrowUp' ? items[items.length - 1] : items[0];
      if (target) {
        event.preventDefault();
        target.focus();
      }
    });
  });
  document.querySelectorAll('[data-work-menu]').forEach(menu => {
    if (menu.dataset.workMenuBound === '1') return;
    menu.dataset.workMenuBound = '1';
    menu.addEventListener('keydown', event => {
      const items = Array.from(menu.querySelectorAll('[role="menuitem"]:not(:disabled)'));
      if (!items.length) return;
      const currentIndex = items.indexOf(document.activeElement);
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        items[(currentIndex + 1 + items.length) % items.length].focus();
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        items[(currentIndex - 1 + items.length) % items.length].focus();
      } else if (event.key === 'Home') {
        event.preventDefault();
        items[0].focus();
      } else if (event.key === 'End') {
        event.preventDefault();
        items[items.length - 1].focus();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeWorkMenu({ restoreFocus: true });
      } else if (event.key === 'Tab') {
        closeWorkMenu();
      }
    });
  });
  document.querySelectorAll('[data-download-menu-action]').forEach(btn => {
    if (btn.dataset.workMenuBound === '1') return;
    btn.dataset.workMenuBound = '1';
    btn.addEventListener('click', async event => {
      event.stopPropagation();
      const id = btn.dataset.downloadMenuAction || '';
      closeWorkMenu({ restoreFocus: true });
      await handleDownloadToggle(id);
    });
  });
}

function setChamberRowMenuOpen(key) {
  chamberRowMenuKey = key || '';
  document.querySelectorAll('[data-chamber-row-menu-toggle]').forEach(toggle => {
    const isOpen = toggle.dataset.chamberRowMenuToggle === chamberRowMenuKey;
    toggle.setAttribute('aria-expanded', String(isOpen));
    const menuId = toggle.getAttribute('aria-controls');
    const menu = menuId ? document.getElementById(menuId) : null;
    if (menu) menu.hidden = !isOpen;
  });
  document.querySelectorAll('.chamber-row-card').forEach(card => {
    const toggle = card.querySelector('[data-chamber-row-menu-toggle]');
    const isOpen = Boolean(toggle && toggle.dataset.chamberRowMenuToggle === chamberRowMenuKey);
    card.classList.toggle('row-menu-open', isOpen);
  });
}

function closeChamberRowMenu({ restoreFocus = false } = {}) {
  if (!chamberRowMenuKey) return;
  const key = chamberRowMenuKey;
  setChamberRowMenuOpen('');
  if (restoreFocus) {
    const toggle = Array.from(document.querySelectorAll('[data-chamber-row-menu-toggle]'))
      .find(btn => btn.dataset.chamberRowMenuToggle === key);
    if (toggle) toggle.focus({ preventScroll: true });
  }
}

function bindChamberRowMenus() {
  if (!chamberRowMenuGlobalEventsBound) {
    chamberRowMenuGlobalEventsBound = true;
    document.addEventListener('click', event => {
      if (!chamberRowMenuKey) return;
      const target = event.target instanceof Element ? event.target : null;
      if (target && target.closest('[data-chamber-row-menu-panel], [data-chamber-row-menu-toggle]')) return;
      closeChamberRowMenu();
    });
    document.addEventListener('keydown', event => {
      if (event.key !== 'Escape' || !chamberRowMenuKey || event.defaultPrevented) return;
      event.preventDefault();
      closeChamberRowMenu({ restoreFocus: true });
    }, true);
  }
  document.querySelectorAll('[data-chamber-row-menu-toggle]').forEach(btn => {
    if (btn.dataset.chamberRowMenuBound === '1') return;
    btn.dataset.chamberRowMenuBound = '1';
    btn.addEventListener('click', event => {
      event.stopPropagation();
      const key = btn.dataset.chamberRowMenuToggle || '';
      if (chamberRowMenuKey === key) {
        chamberRowQuickAdd = false;
        closeChamberRowMenu();
        return;
      }
      setChamberRowMenuOpen(key);
    });
    btn.addEventListener('keydown', event => {
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
      const key = btn.dataset.chamberRowMenuToggle || '';
      if (chamberRowMenuKey !== key) setChamberRowMenuOpen(key);
      const menuId = btn.getAttribute('aria-controls');
      const menu = menuId ? document.getElementById(menuId) : null;
      const items = menu ? Array.from(menu.querySelectorAll('[role="menuitem"]:not(:disabled)')) : [];
      const target = event.key === 'ArrowUp' ? items[items.length - 1] : items[0];
      if (target) {
        event.preventDefault();
        target.focus();
      }
    });
  });
  document.querySelectorAll('[data-chamber-row-menu-panel]').forEach(menu => {
    if (menu.dataset.chamberRowMenuBound === '1') return;
    menu.dataset.chamberRowMenuBound = '1';
    menu.addEventListener('keydown', event => {
      const items = Array.from(menu.querySelectorAll('[role="menuitem"]:not(:disabled)'));
      if (!items.length) return;
      const currentIndex = items.indexOf(document.activeElement);
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        items[(currentIndex + 1 + items.length) % items.length].focus();
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        items[(currentIndex - 1 + items.length) % items.length].focus();
      } else if (event.key === 'Home') {
        event.preventDefault();
        items[0].focus();
      } else if (event.key === 'End') {
        event.preventDefault();
        items[items.length - 1].focus();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeChamberRowMenu({ restoreFocus: true });
      } else if (event.key === 'Tab') {
        closeChamberRowMenu();
      }
    });
  });
}

function formatLocalDate(value) {
  const date = new Date(Number(value) || Date.now());
  try {
    return new Intl.DateTimeFormat('uk-UA', { day: 'numeric', month: 'long', year: 'numeric' }).format(date);
  } catch (error) {
    return date.toLocaleDateString();
  }
}

function localDialogRoot() {
  return document.getElementById('local-dialog-root');
}

let localDialogPendingAction = 'cancel';

function closeLocalDialogWith(actionId) {
  if (!localDialogActiveFinish) return;
  localDialogPendingAction = actionId;
  // Закриваємо діалог як накладку: «назад» / Esc / кнопка / клік по фону
  // роблять один і той самий крок історії.
  if (requestBack()) return;
  const finish = localDialogActiveFinish;
  localDialogActiveFinish = null;
  finish(actionId);
}

function openLocalDialog({ title, subtitle = '', bodyHtml = '', actions = [], cancelId = 'cancel', checkbox = null }) {
  return new Promise(resolve => {
    const root = localDialogRoot();
    if (!root) {
      resolve({ actionId: cancelId, checked: false });
      return;
    }
    if (localDialogActiveFinish) {
      const previous = localDialogActiveFinish;
      localDialogActiveFinish = null;
      previous(cancelId);
    }
    const buttons = actions.map(action => {
      const styles = action.variant === 'primary'
        ? 'bg-accentSolid text-accentInk border-accent hover:opacity-90'
        : action.variant === 'danger'
          ? 'bg-[#B42318] text-white border-[#B42318] hover:opacity-90'
          : 'bg-card text-ink border-borderline hover:bg-elevated';
      return `<button type="button" data-local-dialog-action="${escapeHTML(action.id)}" class="min-h-[42px] px-4 rounded-xl border text-sm font-semibold transition ${styles}">${escapeHTML(action.label)}</button>`;
    }).join('');
    const checkboxHtml = checkbox ? `
      <label class="flex items-start gap-2.5 mr-auto py-1.5 text-xs text-ink cursor-pointer max-w-md">
        <input type="checkbox" data-local-dialog-checkbox class="mt-0.5 w-4 h-4 accent-[var(--color-accent)] shrink-0" ${checkbox.checked ? 'checked' : ''} />
        <span class="leading-relaxed">${escapeHTML(checkbox.label)}</span>
      </label>
    ` : '';
    root.innerHTML = `
      <div class="absolute inset-0 bg-black/50 backdrop-blur-[1px]" data-local-dialog-backdrop></div>
      <div role="dialog" aria-modal="true" aria-labelledby="local-dialog-title" class="relative w-full max-w-2xl max-h-[88vh] flex flex-col bg-card border border-borderline rounded-2xl shadow-2xl overflow-hidden">
        <div class="flex items-start justify-between gap-4 px-5 py-4 border-b border-borderline">
          <div class="min-w-0">
            <div class="text-[10px] font-bold uppercase tracking-wide text-accent">Моя бібліотека</div>
            <h2 id="local-dialog-title" class="font-serif text-xl font-semibold text-ink mt-1">${escapeHTML(title)}</h2>
            ${subtitle ? `<p class="text-xs text-muted mt-1">${escapeHTML(subtitle)}</p>` : ''}
          </div>
          <button type="button" data-local-dialog-action="${escapeHTML(cancelId)}" aria-label="Закрити" class="shrink-0 w-9 h-9 rounded-full bg-elevated text-muted hover:text-ink flex items-center justify-center text-lg">✕</button>
        </div>
        <div class="px-5 py-4 overflow-y-auto space-y-3 text-sm text-ink">${bodyHtml}</div>
        <div class="px-5 py-4 border-t border-borderline bg-paper/60 flex flex-wrap items-center justify-end gap-2">${checkboxHtml}${buttons}</div>
      </div>
    `;
    root.classList.remove('hidden');
    const finish = actionId => {
      const checkboxEl = root.querySelector('[data-local-dialog-checkbox]');
      const checked = !!(checkboxEl && checkboxEl.checked);
      root.classList.add('hidden');
      root.innerHTML = '';
      resolve({ actionId, checked });
    };
    localDialogActiveFinish = finish;
    localDialogPendingAction = cancelId;
    pushOverlay(
      'local-dialog',
      () => {
        const activeFinish = localDialogActiveFinish;
        if (!activeFinish) return;
        localDialogActiveFinish = null;
        activeFinish(localDialogPendingAction || cancelId);
      },
      () => !!localDialogActiveFinish && !!root.querySelector('[role="dialog"]')
    );
    root.querySelectorAll('[data-local-dialog-action]').forEach(button => {
      button.addEventListener('click', () => closeLocalDialogWith(button.dataset.localDialogAction));
    });
    root.querySelector('[data-local-dialog-backdrop]')?.addEventListener('click', () => closeLocalDialogWith(cancelId));
    const focusTarget = root.querySelector('[data-local-dialog-action="' + cancelId + '"]')
      || root.querySelector('[data-local-dialog-action]');
    if (focusTarget) focusTarget.focus();
  });
}

function showLocalDialog(options) {
  return openLocalDialog(options).then(result => result.actionId);
}

function showLocalMessage(title, bodyHtml) {
  return showLocalDialog({
    title,
    bodyHtml,
    actions: [{ id: 'close', label: 'Закрити', variant: 'primary' }],
    cancelId: 'close'
  });
}

function isStorageConnectionError(error) {
  if (!error) return false;
  if (error.name === 'InvalidStateError') return true;
  return /database connection is (closing|closed)|connection is closing|connection to indexed database server lost|database is not open/i.test(String(error.message || ''));
}

function storageRetryHint(error) {
  if (!isStorageConnectionError(error)) return '';
  return '<p class="text-xs text-muted leading-relaxed">Браузер закрив локальне сховище — так буває, коли вкладка була у фоні або в приватному режимі Safari. Спробуйте ще раз.</p>';
}

function showLocalConfirm({ title, bodyHtml, confirmLabel, cancelLabel, confirmVariant = 'primary' }) {
  return openLocalDialog({
    title,
    bodyHtml,
    actions: [
      { id: 'cancel', label: cancelLabel || 'Скасувати', variant: 'secondary' },
      { id: 'confirm', label: confirmLabel || 'Підтвердити', variant: confirmVariant }
    ],
    cancelId: 'cancel'
  }).then(result => result.actionId === 'confirm');
}

function showLocalUpdateConfirm({ title, bodyHtml, confirmLabel, cancelLabel, checkboxLabel }) {
  return openLocalDialog({
    title,
    bodyHtml,
    checkbox: { label: checkboxLabel, checked: false },
    actions: [
      { id: 'cancel', label: cancelLabel || 'Залишити стару версію', variant: 'secondary' },
      { id: 'confirm', label: confirmLabel || 'Замінити версію', variant: 'primary' }
    ],
    cancelId: 'cancel'
  }).then(result => ({ confirmed: result.actionId === 'confirm', backup: result.checked }));
}

function saveLocalModuleFile(record, fileName) {
  const source = record && typeof record.source === 'string' ? record.source : '';
  if (!source) return false;
  try {
    const blob = new Blob([source], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = fileName;
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
    return true;
  } catch (error) {
    console.warn('Не вдалося підготувати файл модуля:', error);
    return false;
  }
}

function downloadLocalModuleBackup(record, oldModule) {
  const originalName = String((record && record.fileName) || `${record && record.id}.md`);
  const baseName = originalName.replace(/\.md$/i, '');
  const version = oldModule && oldModule.version ? `-v${oldModule.version}` : '';
  return saveLocalModuleFile(record, `${baseName}${version}-backup.md`);
}

function downloadLocalModule(record) {
  const originalName = String((record && record.fileName) || `${record && record.id}.md`);
  const fileName = /\.md$/i.test(originalName) ? originalName : `${originalName}.md`;
  return saveLocalModuleFile(record, fileName);
}

function renderListHtml(items) {
  if (!items || !items.length) return '';
  return `<ul class="space-y-1.5 list-disc pl-5">${items.map(item => `<li class="leading-relaxed">${escapeHTML(item)}</li>`).join('')}</ul>`;
}

function renderModuleWarnings(warnings) {
  if (!warnings || !warnings.length) return '';
  return `
    <div class="rounded-xl border border-gold/35 bg-goldSoft/50 p-3.5 space-y-1.5">
      <div class="text-xs font-bold uppercase text-gold">Попередження</div>
      ${renderListHtml(warnings)}
    </div>
  `;
}

function renderDiffBody(diff, existingEntry, parsed, fileName) {
  const oldTitle = (existingEntry && existingEntry.parsed && existingEntry.parsed.module && getModuleTitleFromParsed(existingEntry.parsed)) || existingEntry.record.id;
  const newTitle = getModuleTitleFromParsed(parsed);
  const versionLine = `${escapeHTML(oldTitle)} · версія ${diff.oldVersion} → ${diff.newVersion}`;
  const filesLine = `Було: ${escapeHTML(existingEntry.record.fileName || existingEntry.record.id)}. Нове: ${escapeHTML(fileName || parsed.module.id)}.`;

  const groupHtml = diff.groups.map(group => {
    const shown = group.items.slice(0, 25);
    const rest = group.total - shown.length;
    return `
      <section class="rounded-xl border border-borderline bg-paper/50 p-3.5 space-y-2">
        <div class="flex items-center justify-between gap-3">
          <h3 class="text-sm font-semibold text-ink">${escapeHTML(group.title)}</h3>
          <span class="text-[10px] px-2 py-0.5 rounded-full bg-elevated border border-borderline text-muted font-semibold">${group.total}</span>
        </div>
        ${renderListHtml(shown)}
        ${rest > 0 ? `<div class="text-xs text-muted">…і ще ${rest} ${rest === 1 ? 'зміна' : 'змін'} у цій категорії.</div>` : ''}
      </section>
    `;
  }).join('');

  return `
    <div class="space-y-3">
      <div class="rounded-xl bg-elevated/60 border border-borderline p-3.5">
        <div class="text-sm font-semibold text-ink">${versionLine}</div>
        <div class="text-xs text-muted mt-1">${filesLine}</div>
      </div>
      ${diff.versionWarning ? `<div class="rounded-xl border border-gold/35 bg-goldSoft/50 p-3.5 text-xs leading-relaxed text-ink">${escapeHTML(diff.versionWarning)}</div>` : ''}
      ${renderModuleWarnings(parsed.warnings)}
      ${diff.hasChanges
        ? groupHtml
        : '<div class="rounded-xl border border-borderline bg-paper/50 p-4 text-sm text-muted">Змін у змісті не знайдено: файл має той самий id і той самий текст модуля.</div>'}
      <p class="text-xs text-muted leading-relaxed">Стара версія залишиться без змін, доки ви не натиснете «Замінити версію».</p>
    </div>
  `;
}

function getModuleTitleFromParsed(parsed) {
  if (!parsed || !parsed.module) return '';
  const meta = parsed.module.meta || {};
  return meta.titleUk || meta.titleOriginal || parsed.module.id || '';
}

function moduleSummaryBody(parsed, fileName) {
  const module = parsed.module;
  const work = parsed.work;
  const metaRows = [
    ['Назва', getOperaTitle(work)],
    ['Оригінал', work.titleOriginal || '—'],
    ['Композитор', work.composer || '—'],
    ...(work.translator ? [['Український переклад', work.translator]] : []),
    ['Тип', module.kind === 'chamber' ? getChamberTypeLabel(work) : 'Опера'],
    ['Версія', String(module.version)],
    ['Файл', fileName || '—']
  ];
  return `
    <div class="space-y-3">
      <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
        ${metaRows.map(([label, value]) => `
          <div class="rounded-xl border border-borderline bg-paper/50 px-3.5 py-2.5">
            <div class="text-[10px] font-bold uppercase text-muted">${escapeHTML(label)}</div>
            <div class="text-sm font-semibold text-ink mt-0.5 break-words">${escapeHTML(value)}</div>
          </div>
        `).join('')}
      </div>
      ${renderModuleWarnings(parsed.warnings)}
      <p class="text-xs text-muted leading-relaxed">Модуль буде збережено лише в цьому браузері (IndexedDB). Він не додається до каталогу репозиторію.</p>
    </div>
  `;
}

async function importSingleLocalFile(file, expectedId = '') {
  let source = '';
  try {
    source = await file.text();
  } catch (error) {
    await showLocalMessage('Не вдалося прочитати файл', `<p>Браузер не зміг прочитати <code>${escapeHTML(file.name)}</code>.</p>`);
    return;
  }
  const parsed = parseModuleMarkdown(source);
  if (!parsed.ok || !parsed.module || !parsed.work) {
    await showLocalMessage('Не вдалося імпортувати модуль', `
      <p class="text-sm text-ink">Файл <code>${escapeHTML(file.name || 'без назви')}</code> не відповідає специфікації:</p>
      ${renderListHtml(parsed.errors.length ? parsed.errors : ['Невідома помилка розбору.'])}
      <p class="text-xs text-muted leading-relaxed">Виправте ці місця у Markdown-файлі та спробуйте імпортувати знову. Поточні модули не змінено.</p>
    `);
    return;
  }

  if (expectedId && parsed.module.id !== expectedId) {
    await showLocalMessage('Це інший модуль', `
      <p>Ви обрали оновлення для модуля <code>${escapeHTML(expectedId)}</code>, але у файлі вказано <code>${escapeHTML(parsed.module.id)}</code>.</p>
      <p class="text-xs text-muted">Щоб оновити модуль, виберіть файл із тим самим <code>id</code>. Щоб додати новий модуль, скористайтеся кнопкою «Імпортувати .md».</p>
    `);
    return;
  }

  const existingBuiltin = (DB.operas || []).find(work => work && work.id === parsed.module.id && !work.local);
  if (existingBuiltin) {
    await showLocalMessage('Ідентифікатор уже зайнятий', `
      <p>Модуль із <code>id: ${escapeHTML(parsed.module.id)}</code> уже є серед вбудованих матеріалів читалки.</p>
      <p class="text-xs text-muted">Змініть поле <code>id</code> у front matter на інше унікальне значення (наприклад, додайте суфікс <code>-local</code>) і спробуйте знову.</p>
    `);
    return;
  }

  const existingEntry = localModuleEntries.get(parsed.module.id);
  try {
    if (existingEntry) {
      const oldParsed = existingEntry.parsed;
      const oldModule = oldParsed && oldParsed.module ? oldParsed.module : null;
      const diff = diffModules(oldModule, parsed.module);
      const { confirmed, backup } = await showLocalUpdateConfirm({
        title: 'Замінити стару версію модуля?',
        bodyHtml: renderDiffBody(diff, existingEntry, parsed, file.name),
        confirmLabel: 'Замінити версію',
        cancelLabel: 'Залишити стару версію',
        checkboxLabel: 'Зберегти копію попередньої версії (.md) у завантаженнях'
      });
      if (!confirmed) return;
      if (backup) downloadLocalModuleBackup(existingEntry.record, oldModule);
      const wasOpen = state.screen !== 'catalog' && state.returnToLocal
        && (state.selectedOperaId === parsed.module.id || state.selectedChamberId === parsed.module.id);
      const now = Date.now();
      await putLocalModuleRecord({
        ...existingEntry.record,
        id: parsed.module.id,
        fileName: file.name || existingEntry.record.fileName,
        source,
        updatedAt: now
      });
      await loadLocalModules();
      localImportDrawerOpen = false;
      localCardMenuOpenId = '';
      showToast(`Модуль «${getModuleTitleFromParsed(parsed)}» оновлено.${backup ? ' Копію попередньої версії збережено.' : ''}`);
      if (wasOpen) await openLocalModule(parsed.module.id);
      else render();
      return;
    }

    if (parsed.warnings.length) {
      const confirmed = await showLocalConfirm({
        title: 'Імпортувати модуль?',
        bodyHtml: moduleSummaryBody(parsed, file.name),
        confirmLabel: 'Імпортувати',
        cancelLabel: 'Скасувати'
      });
      if (!confirmed) return;
    }

    const now = Date.now();
    await putLocalModuleRecord({
      id: parsed.module.id,
      fileName: file.name || `${parsed.module.id}.md`,
      source,
      importedAt: now,
      updatedAt: now
    });
    await loadLocalModules();
    localImportDrawerOpen = false;
    localCardMenuOpenId = '';
    showToast(`Модуль «${getModuleTitleFromParsed(parsed)}» додано до локальної бібліотеки.`);
    render();
  } catch (error) {
    await showLocalMessage('Помилка локального сховища', `<p>Не вдалося зберегти модуль: ${escapeHTML((error && error.message) || 'невідома помилка')}.</p>${storageRetryHint(error)}`);
  }
}

export async function importLocalFiles(fileList, expectedId = '') {
  const selectedFiles = Array.from(fileList || []).filter(Boolean);
  const files = expectedId ? selectedFiles.slice(0, 1) : selectedFiles;
  if (!files.length || localImportBusy) return;
  localImportBusy = true;
  try {
    for (let i = 0; i < files.length; i += 1) {
      await importSingleLocalFile(files[i], i === 0 ? expectedId : '');
    }
  } finally {
    localImportBusy = false;
  }
}

let localImportExpectedId = '';
export function openLocalImportPicker(expectedId = '') {
  localImportExpectedId = expectedId || '';
  const input = document.getElementById('local-import-input');
  if (!input) return;
  input.value = '';
  input.click();
}

function bindLocalImportInput() {
  const input = document.getElementById('local-import-input');
  if (!input || input.dataset.bound === '1') return;
  input.dataset.bound = '1';
  input.addEventListener('change', async () => {
    const files = Array.from(input.files || []);
    const expectedId = localImportExpectedId;
    localImportExpectedId = '';
    input.value = '';
    await importLocalFiles(files, expectedId);
  });
}

function localModuleEntryForDisplay(id) {
  return localModuleEntries.get(id) || null;
}

function renderLocalIcon(name, className = 'w-4 h-4') {
  const icons = {
    upload: '<path d="M12 16V4M7 9l5-5 5 5M5 20h14"/>',
    arrowUp: '<path d="M12 19V5M6 12l6-6 6 6"/>',
    arrowRight: '<path d="M5 12h14M13 6l6 6-6 6"/>',
    refresh: '<path d="M20 11a8 8 0 1 0-2.4 6.4M20 4v7h-7"/>',
    download: '<path d="M12 4v11M7 10l5 5 5-5M5 20h14"/>',
    check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
    trash: '<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5M14 11v5"/>',
    search: '<circle cx="11" cy="11" r="7"/><path d="M20 20l-3.6-3.6"/>',
    close: '<path d="M6 6l12 12M18 6L6 18"/>',
    file: '<path d="M7 3h7l4 4v14H7zM14 3v4h4"/>',
    chevronDown: '<path d="M6 9l6 6 6-6"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
    more: '<circle cx="5" cy="12" r="1.5" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1.5" fill="currentColor" stroke="none"/>'
  };
  return `<svg viewBox="0 0 24 24" aria-hidden="true" class="${className}" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${icons[name] || ''}</svg>`;
}

function renderLocalSearchBox(variant = 'desktop', placeholder = 'Пошук у локальних модулях…') {
  const id = variant === 'desktop' ? 'desktop-search' : 'mobile-search';
  return `
    <div class="relative">
      <span class="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 text-muted">${renderLocalIcon('search')}</span>
      <input id="${id}" type="text" value="${escapeHTML(state.searchQuery)}" placeholder="${escapeHTML(placeholder)}" aria-label="${escapeHTML(placeholder)}"
        class="w-full min-h-[48px] pl-11 pr-12 py-2.5 rounded-2xl bg-card border border-borderline text-sm text-ink placeholder:text-muted/75 focus:outline-none focus:border-accent focus:ring-2 focus:ring-accent/15" />
      <button type="button" data-clear-search="${id}" aria-label="Очистити пошук" title="Очистити пошук"
        class="absolute right-2 top-1/2 -translate-y-1/2 w-9 h-9 rounded-full flex items-center justify-center text-muted hover:text-ink hover:bg-elevated transition ${state.searchQuery ? '' : 'hidden'}">${renderLocalIcon('close')}</button>
    </div>
  `;
}

function renderLocalModuleCard(entry, variant = 'desktop') {
  const { record, parsed } = entry;
  const work = parsed.work;
  const module = parsed.module;
  const id = work.id;
  const safeId = escapeHTML(id);
  const title = getOperaTitle(work);
  const isChamber = isChamberWork(work);
  const menuOpen = localCardMenuOpenId === id;
  const sceneCount = isChamber
    ? getChamberNumbers(work).length
    : (work.acts || []).reduce((sum, act) => sum + (act.scenes || []).length, 0);
  const unit = isChamber ? pluralUk(sceneCount, 'номер', 'номери', 'номерів') : pluralUk(sceneCount, 'сцена', 'сцени', 'сцен');
  const metaParts = [
    getOperaLanguage(work),
    `${sceneCount} ${unit}`,
    work.librettist || '',
    work.translator ? `перекл. ${work.translator}` : ''
  ].filter(Boolean);
  return `
    <article class="local-card" data-local-card="${safeId}" aria-labelledby="local-card-title-${safeId}">
      <div class="local-card-main">
        <div class="local-card-badges">
          <span class="text-[11px] font-bold uppercase text-accent">${escapeHTML(work.composer || '')}</span>
          <span class="text-[10px] px-2 py-0.5 rounded bg-accentSoft text-accent border border-accent/20 font-bold uppercase">Локальний</span>
          <span class="text-[10px] px-2 py-0.5 rounded bg-navySoft text-navy font-semibold">${escapeHTML(isChamber ? getChamberTypeLabel(work) : 'Опера')}</span>
          <span class="text-[10px] px-2 py-0.5 rounded bg-goldSoft text-gold border border-gold/25 font-semibold">v${escapeHTML(String(module.version))}</span>
        </div>
        <h3 id="local-card-title-${safeId}" class="font-serif text-xl sm:text-[1.35rem] font-semibold text-ink mt-2 leading-snug">${escapeHTML(title)}</h3>
        ${getOperaSubtitle(work) ? `<div class="font-serif italic text-xs text-muted mt-0.5">${escapeHTML(getOperaSubtitle(work))}</div>` : ''}
        <p class="text-xs text-muted mt-2 leading-relaxed">${escapeHTML(metaParts.join(' · '))}</p>
        <div class="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-muted mt-1.5">
          <span class="font-mono text-[10.5px] break-all">${escapeHTML(record.fileName || module.id)}</span>
          <span aria-hidden="true">·</span>
          <span>оновлено ${escapeHTML(formatLocalDate(record.updatedAt))}</span>
        </div>
      </div>
      <div class="local-card-footer">
        <button type="button" data-local-open="${safeId}" class="local-card-open" aria-label="Відкрити модуль «${escapeHTML(title)}»">Відкрити ${renderLocalIcon('arrowRight')}</button>
      </div>
      <button type="button" id="local-card-menu-toggle-${safeId}" data-local-menu-toggle="${safeId}" class="local-card-menu-toggle" aria-label="Більше дій для модуля «${escapeHTML(title)}»" title="Більше дій" aria-haspopup="menu" aria-expanded="${menuOpen}" aria-controls="local-card-menu-${safeId}">${renderLocalIcon('more', 'w-5 h-5')}</button>
      <div id="local-card-menu-${safeId}" class="local-card-menu" data-local-menu="${safeId}" role="menu" aria-labelledby="local-card-menu-toggle-${safeId}" ${menuOpen ? '' : 'hidden'}>
        <button type="button" role="menuitem" data-local-update="${safeId}" class="local-menu-item">${renderLocalIcon('refresh', 'w-[17px] h-[17px]')}<span>Оновити</span></button>
        <button type="button" role="menuitem" data-local-download="${safeId}" class="local-menu-item">${renderLocalIcon('arrowUp', 'w-[17px] h-[17px]')}<span>Завантажити модуль</span></button>
        <div class="local-menu-divider" role="separator"></div>
        <button type="button" role="menuitem" data-local-delete="${safeId}" class="local-menu-item local-menu-item--danger">${renderLocalIcon('trash', 'w-[17px] h-[17px]')}<span>Видалити</span></button>
      </div>
    </article>
  `;
}

function getLibraryTab() {
  // «Завантажені» існують лише тоді, коли є хоч один завантажений твір.
  if (!downloadedWorks.size) return 'local';
  if (state.libraryTab === 'downloads' || state.libraryTab === 'local') return state.libraryTab;
  return 'downloads';
}

function renderDownloadedWorkCard(summary, variant = 'desktop') {
  const work = getWorkById(summary.id) || summary.work;
  if (!work) return '';
  const id = work.id;
  const safeId = escapeHTML(id);
  const title = getOperaTitle(work);
  const chamber = isChamberWork(work);
  const stale = isDownloadStale(id);
  const sceneCount = chamber
    ? getChamberNumbers(work).length
    : (work.acts || []).reduce((sum, act) => sum + (act.scenes || []).length, 0);
  const actCount = (work.acts || []).length;
  const countText = chamber
    ? `${sceneCount} ${pluralUk(sceneCount, 'номер', 'номери', 'номерів')}`
    : `${actCount} ${pluralUk(actCount, 'дія', 'дії', 'дій')} · ${sceneCount} ${pluralUk(sceneCount, 'сцена', 'сцени', 'сцен')}`;
  const metaParts = [
    getOperaLanguage(work),
    countText,
    work.librettist || '',
    work.translator ? `перекл. ${work.translator}` : ''
  ].filter(Boolean);
  const filesCount = (summary.files || []).length;
  return `
    <article class="local-card" data-download-card="${safeId}" aria-labelledby="download-card-title-${safeId}">
      <div class="local-card-main">
        <div class="local-card-badges">
          <span class="text-[11px] font-bold uppercase text-accent">${escapeHTML(work.composer || '')}</span>
          <span class="text-[10px] px-2 py-0.5 rounded ${stale ? 'bg-goldSoft text-gold border border-gold/25' : 'bg-accentSoft text-accent border border-accent/20'} font-bold uppercase">${stale ? 'Є оновлення' : 'Офлайн'}</span>
          <span class="text-[10px] px-2 py-0.5 rounded bg-navySoft text-navy font-semibold">${escapeHTML(chamber ? getChamberTypeLabel(work) : 'Опера')}</span>
          <span class="text-[10px] px-2 py-0.5 rounded bg-elevated text-muted border border-borderline font-semibold">${escapeHTML(formatBytes(summary.bytes))}</span>
        </div>
        <h3 id="download-card-title-${safeId}" class="font-serif text-xl sm:text-[1.35rem] font-semibold text-ink mt-2 leading-snug">${escapeHTML(title)}</h3>
        ${getOperaSubtitle(work) ? `<div class="font-serif italic text-xs text-muted mt-0.5">${escapeHTML(getOperaSubtitle(work))}</div>` : ''}
        <p class="text-xs text-muted mt-2 leading-relaxed">${escapeHTML(metaParts.join(' · '))}</p>
        <div class="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-muted mt-1.5">
          <span>завантажено ${escapeHTML(formatLocalDate(summary.downloadedAt))}</span>
          <span aria-hidden="true">·</span>
          <span>${filesCount} ${pluralUk(filesCount, 'файл', 'файли', 'файлів')} дій</span>
        </div>
      </div>
      <div class="local-card-footer download-card-footer">
        <button type="button" data-local-open="${safeId}" class="local-card-open" aria-label="Відкрити твір «${escapeHTML(title)}»">Відкрити ${renderLocalIcon('arrowRight')}</button>
        ${stale ? `<button type="button" data-download-refresh="${safeId}" class="download-card-action" aria-label="Оновити завантаження твору «${escapeHTML(title)}»" title="Оновити завантаження">${renderLocalIcon('refresh', 'w-[18px] h-[18px]')}</button>` : ''}
        <button type="button" data-download-remove="${safeId}" class="download-card-action download-card-action--danger" aria-label="Видалити твір «${escapeHTML(title)}» із завантажень" title="Видалити із завантажень">${renderLocalIcon('trash', 'w-[18px] h-[18px]')}</button>
      </div>
    </article>
  `;
}

function renderLocalImportZone(variant = 'desktop') {
  const open = localImportDrawerOpen;
  return `
    <section class="local-import-drawer ${open ? 'is-open' : ''}" data-local-import-drawer aria-labelledby="local-import-title">
      <button type="button" class="local-import-toggle" data-local-import-toggle aria-expanded="${open}" aria-controls="local-import-panel">
        <span class="local-import-icon">${renderLocalIcon('upload', 'w-5 h-5')}</span>
        <span class="local-import-heading">
          <span id="local-import-title" class="local-import-title">Додати ще один модуль</span>
          <span class="local-import-summary">Імпортувати <code>.md</code> у бібліотеку</span>
        </span>
        <span class="local-import-chevron">${renderLocalIcon('chevronDown', 'w-5 h-5')}</span>
      </button>
      <div id="local-import-panel" class="local-import-panel" data-local-import-panel aria-hidden="${!open}" ${open ? '' : 'inert'}>
        <div class="local-import-panel-inner">
          <div class="local-import-panel-body">
            <p>Оберіть <code>.md</code>-файл. Якщо <code>id</code> уже є в бібліотеці, читалка покаже відмінності й запитає підтвердження перед заміною версії.</p>
            <button type="button" data-local-import class="min-h-[46px] px-5 rounded-xl bg-accentSolid text-accentInk text-sm font-semibold hover:opacity-90 transition inline-flex items-center justify-center gap-2 shrink-0">${renderLocalIcon('upload')} Імпортувати .md</button>
          </div>
        </div>
      </div>
    </section>
  `;
}

function renderLocalCatalogContent(variant = 'desktop') {
  const activeTab = getLibraryTab();
  const downloadedCount = downloadedWorks.size;
  const localEntries = getLocalModuleEntries()
    .slice()
    .sort((a, b) => getOperaTitle(a.parsed.work).localeCompare(getOperaTitle(b.parsed.work), 'uk'));
  const localCount = localEntries.length;
  const q = state.searchQuery.trim();
  const query = normalizeSearch(q);

  const intro = `
    <div class="min-w-0">
      <h1 class="font-serif text-3xl sm:text-4xl font-semibold text-ink">Моя бібліотека</h1>
      <p class="text-sm text-muted mt-2">${activeTab === 'downloads'
        ? (downloadedCount
          ? `${downloadedCount} ${pluralUk(downloadedCount, 'завантажений твір', 'завантажені твори', 'завантажених творів')} · доступні офлайн на цьому пристрої`
          : 'Твори, завантажені для читання офлайн')
        : (localCount
          ? `${localCount} ${pluralUk(localCount, 'модуль', 'модулі', 'модулів')} · лише на цьому пристрої`
          : 'Особиста бібліотека Markdown-модулів')}</p>
    </div>
  `;
  const tabButton = (id, label, count) => {
    const active = activeTab === id;
    return `<button type="button" role="tab" id="library-tab-${id}" aria-selected="${active}" aria-controls="library-tab-panel"
      data-library-tab="${id}" class="library-tab ${active ? 'is-active' : ''}">
      <span>${label}</span>
      <span class="library-tab-count" aria-hidden="true">${count}</span>
    </button>`;
  };
  // Перемикач розділів потрібен лише тоді, коли є завантажені твори.
  const hasTabs = downloadedCount > 0;
  const tabsHtml = hasTabs ? `
    <div class="library-tabs" role="tablist" aria-label="Розділи бібліотеки">
      ${tabButton('downloads', 'Завантажені', downloadedCount)}
      ${tabButton('local', 'Локальні модулі', localCount)}
    </div>
  ` : '';
  const panelAttrs = hasTabs
    ? `id="library-tab-panel" role="tabpanel" aria-labelledby="library-tab-${activeTab}"`
    : 'id="library-local-panel"';

  let errorHtml = '';
  let empty = '';
  let list = '';
  let searchHtml = '';
  let searchResultsHtml = '';
  let importZone = '';
  let footnote = '';

  if (activeTab === 'downloads') {
    const downloads = getDownloadedEntries().slice().sort((a, b) => (Number(b.downloadedAt) || 0) - (Number(a.downloadedAt) || 0));
    const filtered = query
      ? downloads.filter(summary => {
          const work = getWorkById(summary.id) || summary.work;
          if (!work) return false;
          const haystack = normalizeSearch([
            getOperaTitle(work), getOperaSubtitle(work), getOperaComposer(work),
            getOperaLanguage(work), isChamberWork(work) ? getChamberTypeLabel(work) : 'Опера'
          ].filter(Boolean).join(' '));
          return haystack.includes(query);
        })
      : downloads;
    errorHtml = downloadStoreError ? `
      <div class="local-empty rounded-2xl border border-gold/35 bg-goldSoft/50 p-4 text-sm text-ink" role="alert">
        <div class="font-semibold">Сховище завантажень недоступне</div>
        <p class="text-xs text-muted mt-1 leading-relaxed">${escapeHTML(downloadStoreError)}</p>
      </div>
    ` : '';
    if (!downloadedCount) {
      empty = `
        <div class="local-empty bg-card border border-dashed border-borderline rounded-3xl px-6 py-10 text-center">
          <span class="w-14 h-14 rounded-2xl bg-accentSoft text-accent border border-accent/20 flex items-center justify-center mx-auto">${renderLocalIcon('download', 'w-6 h-6')}</span>
          <h2 class="font-serif text-2xl font-semibold text-ink mt-4">Тут з’являться завантажені твори</h2>
          <p class="text-sm text-muted max-w-lg mx-auto leading-relaxed mt-2">Відкрийте каталог опер або камерний вокал і натисніть «Завантажити» біля твору. Він читатиметься без інтернету, поки ви його не видалите.</p>
          <div class="mt-5 flex flex-wrap items-center justify-center gap-2">
            <button type="button" data-empty-open-opera class="min-h-[46px] px-5 rounded-xl bg-accentSolid text-accentInk text-sm font-semibold hover:opacity-90 transition inline-flex items-center justify-center gap-2">Каталог опер</button>
            <button type="button" data-open-chamber-catalog class="min-h-[46px] px-5 rounded-xl bg-card border border-borderline text-sm font-semibold text-ink hover:border-accent/50 transition">Камерний вокал</button>
          </div>
        </div>
      `;
    } else if (filtered.length) {
      list = `<div class="local-grid">${filtered.map(summary => renderDownloadedWorkCard(summary, variant)).join('')}</div>`;
    } else {
      list = `
        <div class="local-empty bg-card border border-borderline rounded-2xl px-5 py-6 text-center">
          <div class="text-sm font-semibold text-ink">Нічого не знайдено</div>
          <div class="text-xs text-muted mt-1">Спробуйте інший запит або очистіть пошук.</div>
        </div>
      `;
    }
    searchHtml = downloadedCount ? renderLocalSearchBox(variant, 'Пошук у завантажених творах…') : '';
    footnote = downloadedCount ? `
      <p class="text-[11px] text-muted leading-relaxed px-1">Завантажені твори зберігаються лише в цьому браузері. Прогрес навчання залишається, навіть якщо видалити твір із завантажень.</p>
    ` : '';
  } else {
    const entries = localEntries;
    const searchResults = collectSearchResults(q);
    errorHtml = localStoreError ? `
      <div class="local-empty rounded-2xl border border-gold/35 bg-goldSoft/50 p-4 text-sm text-ink" role="alert">
        <div class="font-semibold">Локальна бібліотека недоступна</div>
        <p class="text-xs text-muted mt-1 leading-relaxed">${escapeHTML(localStoreError)}</p>
      </div>
    ` : '';
    if (!entries.length) {
      empty = `
        <div class="local-empty bg-card border border-dashed border-borderline rounded-3xl px-6 py-10 text-center">
          <span class="w-14 h-14 rounded-2xl bg-accentSoft text-accent border border-accent/20 flex items-center justify-center mx-auto">${renderLocalIcon('file', 'w-6 h-6')}</span>
          <h2 class="font-serif text-2xl font-semibold text-ink mt-4">Тут з’являться ваші модулі</h2>
          <p class="text-sm text-muted max-w-lg mx-auto leading-relaxed mt-2">Імпортуйте готовий Markdown-модуль (файл <code>.md</code>). Він збережеться лише в цьому браузері й буде доступний щодня без повторного імпорту.</p>
          <button type="button" data-local-import class="mt-5 min-h-[46px] px-5 rounded-xl bg-accentSolid text-accentInk text-sm font-semibold hover:opacity-90 transition inline-flex items-center justify-center gap-2">${renderLocalIcon('upload')} Імпортувати .md</button>
        </div>
      `;
    } else {
      list = `<div class="local-grid">${entries.map(entry => renderLocalModuleCard(entry, variant)).join('')}</div>`;
    }
    searchHtml = entries.length ? renderLocalSearchBox(variant, 'Пошук у локальних модулях…') : '';
    searchResultsHtml = q ? renderDesktopSearchResults(searchResults) : '';
    importZone = entries.length ? renderLocalImportZone(variant) : '';
    footnote = entries.length ? `
      <p class="text-[11px] text-muted leading-relaxed px-1">Локальні модулі не потрапляють до <code>data/catalog.json</code> і не комітяться в git. Вони зберігаються лише в цьому браузері.</p>
    ` : '';
  }

  return { activeTab, errorHtml, empty, list, intro, tabsHtml, panelAttrs, searchHtml, searchResultsHtml, importZone, footnote };
}

export function renderLocalCatalogScreen() {
  const { activeTab, errorHtml, empty, list, intro, tabsHtml, panelAttrs, searchHtml, searchResultsHtml, importZone, footnote } = renderLocalCatalogContent('mobile');
  return `<div class="min-h-screen">
    ${renderMobileTopBar()}
    <div class="p-4 space-y-4 pb-24">
      <button type="button" data-back-to-opera-catalog class="min-h-[44px] px-3 py-2 rounded-xl bg-card border border-borderline text-xs">← Каталог опер</button>
      <div class="local-catalog-head">
        ${intro}
        ${searchHtml}
      </div>
      ${tabsHtml}
      <div ${panelAttrs} class="space-y-4">
        ${searchResultsHtml}
        ${errorHtml}
        ${empty}
        ${list}
        ${importZone}
        ${footnote}
      </div>
    </div>
  </div>`;
}

export function renderDesktopLocalCatalog() {
  const { activeTab, errorHtml, empty, list, intro, tabsHtml, panelAttrs, searchHtml, searchResultsHtml, importZone, footnote } = renderLocalCatalogContent('desktop');
  return `<div class="min-h-screen">
    ${renderDesktopHeader()}
    <main class="px-7 py-10 flex justify-center">
      <div class="local-catalog w-full max-w-[1080px]">
        <div class="flex items-center justify-between gap-3 flex-wrap">
          <button type="button" data-back-to-opera-catalog class="min-h-[40px] px-3 rounded-xl bg-card border border-borderline text-xs font-semibold text-ink hover:bg-elevated transition">← Каталог опер</button>
        </div>
        <div class="local-catalog-head">
          ${intro}
          ${searchHtml}
        </div>
        ${tabsHtml}
        <div ${panelAttrs} class="space-y-5">
          ${searchResultsHtml}
          ${errorHtml}
          ${empty}
          ${list}
          ${importZone}
          ${footnote}
        </div>
      </div>
    </main>
  </div>`;
}

export function openLocalCatalog(tab = '') {
  stopPronunciation();
  state.catalogSection = 'local';
  state.screen = 'catalog';
  state.searchQuery = '';
  state.libraryTab = ['downloads', 'local'].includes(tab) ? tab : (downloadedWorks.size ? 'downloads' : (localModuleEntries.size ? 'local' : 'downloads'));
  state.activeWordFlatIndex = null;
  state.currentLoadedAct = null;
  state.returnToArias = false;
  state.returnToLocal = false;
  localImportDrawerOpen = false;
  localCardMenuOpenId = '';
  persistUI();
  render();
}

export async function openLocalModule(workId) {
  const work = getWorkById(workId);
  if (!work || !isInLibrary(work)) return;
  if (isChamberWork(work)) await openChamberWork(work.id, { fromLocal: true });
  else await openOpera(work.id, { fromLocal: true });
}

function setLocalImportDrawerOpen(open) {
  localImportDrawerOpen = !!open;
  document.querySelectorAll('[data-local-import-drawer]').forEach(drawer => {
    drawer.classList.toggle('is-open', localImportDrawerOpen);
    const toggle = drawer.querySelector('[data-local-import-toggle]');
    const panel = drawer.querySelector('[data-local-import-panel]');
    if (toggle) toggle.setAttribute('aria-expanded', String(localImportDrawerOpen));
    if (panel) {
      panel.toggleAttribute('inert', !localImportDrawerOpen);
      panel.setAttribute('aria-hidden', String(!localImportDrawerOpen));
    }
  });
}

function setLocalCardMenuOpen(id) {
  localCardMenuOpenId = id || '';
  document.querySelectorAll('[data-local-card]').forEach(card => {
    const isOpen = card.dataset.localCard === localCardMenuOpenId;
    const toggle = card.querySelector('[data-local-menu-toggle]');
    const menu = card.querySelector('[data-local-menu]');
    if (toggle) toggle.setAttribute('aria-expanded', String(isOpen));
    if (menu) menu.hidden = !isOpen;
    card.classList.toggle('has-menu-open', isOpen);
  });
}

function closeLocalCardMenu({ restoreFocus = false } = {}) {
  if (!localCardMenuOpenId) return;
  const id = localCardMenuOpenId;
  setLocalCardMenuOpen('');
  if (restoreFocus) {
    const toggle = document.getElementById(`local-card-menu-toggle-${id}`);
    if (toggle) toggle.focus({ preventScroll: true });
  }
}

function bindLocalLibraryGlobalEvents() {
  if (localLibraryGlobalEventsBound) return;
  localLibraryGlobalEventsBound = true;
  document.addEventListener('click', event => {
    if (!localCardMenuOpenId) return;
    const target = event.target instanceof Element ? event.target : null;
    if (target && target.closest('[data-local-menu], [data-local-menu-toggle]')) return;
    closeLocalCardMenu();
  });
  // Capture phase: меню має закрити Esc раніше за глобальний обробник
  // навігації в app.js, інакше Esc сприйметься як «назад» по історії.
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !localCardMenuOpenId || event.defaultPrevented) return;
    event.preventDefault();
    closeLocalCardMenu({ restoreFocus: true });
  }, true);
}

function bindLocalLibraryControls() {
  bindLocalImportInput();
  bindLocalLibraryGlobalEvents();
  document.querySelectorAll('[data-library-tab]').forEach(btn => {
    if (btn.dataset.libraryBound === '1') return;
    btn.dataset.libraryBound = '1';
    btn.addEventListener('click', () => {
      const next = btn.dataset.libraryTab;
      if (!['downloads', 'local'].includes(next) || getLibraryTab() === next) return;
      state.libraryTab = next;
      state.searchQuery = '';
      localCardMenuOpenId = '';
      persistUI();
      render();
    });
  });
  document.querySelectorAll('[data-download-remove]').forEach(btn => {
    if (btn.dataset.libraryBound === '1') return;
    btn.dataset.libraryBound = '1';
    btn.addEventListener('click', event => {
      event.stopPropagation();
      confirmAndRemoveDownload(btn.dataset.downloadRemove || '');
    });
  });
  document.querySelectorAll('[data-download-refresh]').forEach(btn => {
    if (btn.dataset.libraryBound === '1') return;
    btn.dataset.libraryBound = '1';
    btn.addEventListener('click', async event => {
      event.stopPropagation();
      const id = btn.dataset.downloadRefresh || '';
      if (!id) return;
      btn.disabled = true;
      await downloadPublicWork(id, { updated: true });
    });
  });
  document.querySelectorAll('[data-empty-open-opera]').forEach(btn => {
    if (btn.dataset.libraryBound === '1') return;
    btn.dataset.libraryBound = '1';
    btn.addEventListener('click', () => openOperaCatalog());
  });
  document.querySelectorAll('[data-open-local-catalog]').forEach(btn => {
    if (btn.dataset.localBound === '1') return;
    btn.dataset.localBound = '1';
    btn.addEventListener('click', () => openLocalCatalog());
  });
  document.querySelectorAll('[data-local-import-toggle]').forEach(btn => {
    if (btn.dataset.localBound === '1') return;
    btn.dataset.localBound = '1';
    btn.addEventListener('click', () => setLocalImportDrawerOpen(!localImportDrawerOpen));
  });
  document.querySelectorAll('[data-local-import]').forEach(btn => {
    if (btn.dataset.localBound === '1') return;
    btn.dataset.localBound = '1';
    btn.addEventListener('click', () => openLocalImportPicker());
  });
  document.querySelectorAll('[data-local-open]').forEach(btn => {
    if (btn.dataset.localBound === '1') return;
    btn.dataset.localBound = '1';
    btn.addEventListener('click', () => {
      if (localCardMenuOpenId) closeLocalCardMenu();
      openLocalModule(btn.dataset.localOpen);
    });
  });
  document.querySelectorAll('[data-local-menu-toggle]').forEach(btn => {
    if (btn.dataset.localBound === '1') return;
    btn.dataset.localBound = '1';
    btn.addEventListener('click', event => {
      event.stopPropagation();
      const id = btn.dataset.localMenuToggle;
      if (localCardMenuOpenId === id) {
        closeLocalCardMenu();
        return;
      }
      setLocalCardMenuOpen(id);
    });
    btn.addEventListener('keydown', event => {
      if (event.key !== 'ArrowDown') return;
      const id = btn.dataset.localMenuToggle;
      if (localCardMenuOpenId !== id) setLocalCardMenuOpen(id);
      const firstItem = btn.closest('[data-local-card]')?.querySelector('[role="menuitem"]');
      if (firstItem) {
        event.preventDefault();
        firstItem.focus();
      }
    });
  });
  document.querySelectorAll('[data-local-menu]').forEach(menu => {
    if (menu.dataset.localBound === '1') return;
    menu.dataset.localBound = '1';
    menu.addEventListener('keydown', event => {
      const items = Array.from(menu.querySelectorAll('[role="menuitem"]'));
      if (!items.length) return;
      const currentIndex = items.indexOf(document.activeElement);
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        items[(currentIndex + 1 + items.length) % items.length].focus();
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        items[(currentIndex - 1 + items.length) % items.length].focus();
      } else if (event.key === 'Home') {
        event.preventDefault();
        items[0].focus();
      } else if (event.key === 'End') {
        event.preventDefault();
        items[items.length - 1].focus();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeLocalCardMenu({ restoreFocus: true });
      } else if (event.key === 'Tab') {
        closeLocalCardMenu();
      }
    });
  });
  document.querySelectorAll('[data-local-update]').forEach(btn => {
    if (btn.dataset.localBound === '1') return;
    btn.dataset.localBound = '1';
    btn.addEventListener('click', event => {
      event.stopPropagation();
      const id = btn.dataset.localUpdate;
      closeLocalCardMenu();
      openLocalImportPicker(id);
    });
  });
  document.querySelectorAll('[data-local-download]').forEach(btn => {
    if (btn.dataset.localBound === '1') return;
    btn.dataset.localBound = '1';
    btn.addEventListener('click', async event => {
      event.stopPropagation();
      const id = btn.dataset.localDownload;
      closeLocalCardMenu();
      const entry = localModuleEntryForDisplay(id);
      if (!entry) return;
      if (downloadLocalModule(entry.record)) {
        showToast(`Модуль «${getOperaTitle(entry.parsed.work)}» завантажено.`);
      } else {
        await showLocalMessage('Не вдалося завантажити модуль', '<p>Браузер не зміг підготувати файл модуля. Спробуйте ще раз.</p>');
      }
    });
  });
  document.querySelectorAll('[data-local-delete]').forEach(btn => {
    if (btn.dataset.localBound === '1') return;
    btn.dataset.localBound = '1';
    btn.addEventListener('click', async event => {
      event.stopPropagation();
      const id = btn.dataset.localDelete;
      closeLocalCardMenu();
      const entry = localModuleEntryForDisplay(id);
      if (!entry) return;
      const title = getOperaTitle(entry.parsed.work);
      const confirmed = await showLocalConfirm({
        title: `Видалити «${title}»?`,
        bodyHtml: `
          <p>Модуль буде прибрано з локальної бібліотеки цього браузера. Ваш вихідний <code>.md</code>-файл на диску залишиться без змін.</p>
          <p class="text-xs text-muted">Якщо модуль потрібен знову, його можна буде імпортувати повторно.</p>
        `,
        confirmLabel: 'Видалити',
        cancelLabel: 'Скасувати',
        confirmVariant: 'danger'
      });
      if (!confirmed) return;
      try {
        await deleteLocalModuleRecord(id);
        await loadLocalModules();
        localCardMenuOpenId = '';
        if (state.selectedOperaId === id || state.selectedChamberId === id) {
          state.currentLoadedAct = null;
        }
        showToast(`Модуль «${title}» видалено з локальної бібліотеки.`);
        render();
      } catch (error) {
        await showLocalMessage('Не вдалося видалити модуль', `<p>${escapeHTML((error && error.message) || 'Невідома помилка локального сховища.')}</p>${storageRetryHint(error)}`);
      }
    });
  });
}

// Кнопки «←» працюють так само, як жест назад: спершу — історія додатка.
function backOr() {
  requestBack();
}

export async function loadCatalog() {
  try {
    const res = await fetch('./data/catalog.json', { cache: 'no-cache' });
    if (res.ok) {
      const json = await res.json();
      if (json && Array.isArray(json.operas) && json.operas.length > 0) {
        setDB(json);
        setCatalogLoadedFromServer(true);
      }
    }
  } catch (e) {}
}

export function findActMetaBySceneId(opera, sceneId) {
  for (const act of (opera.acts || [])) {
    if ((act.scenes || []).some(sc => sc.id === sceneId)) {
      return act;
    }
  }
  return (opera.acts && opera.acts[0]) || null;
}

export async function ensureActLoaded(opera, sceneId, options = {}) {
  const actMeta = findActMetaBySceneId(opera, sceneId);
  if (!actMeta || !actMeta.file) return null;
  const file = actMeta.file;

  if (loadedActsCache.has(file)) {
    actLoadStates.set(file, { status: 'loaded', error: '', promise: null });
    return loadedActsCache.get(file);
  }

  const current = actLoadStates.get(file);
  if (current && current.status === 'loading' && current.promise) {
    return current.promise;
  }
  if (current && current.status === 'error' && !options.force) {
    return null;
  }

  const promise = (async () => {
    try {
      const summary = downloadedWorks.get(opera.id);
      let actData = null;
      if (summary && (summary.files || []).includes(file)) {
        try {
          actData = await getDownloadedActData(opera.id, file);
        } catch (error) {
          actData = null;
        }
      }
      if (!actData) {
        const res = await fetch(file, { cache: 'no-cache' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        actData = await res.json();
      }
      if (!actData || !Array.isArray(actData.scenes)) throw new Error('Некоректний формат файлу дії');
      loadedActsCache.set(file, actData);
      actLoadStates.set(file, { status: 'loaded', error: '', promise: null });
      return actData;
    } catch (error) {
      actLoadStates.set(file, {
        status: 'error',
        error: (error && error.message) || 'Не вдалося завантажити файл',
        promise: null
      });
      return null;
    }
  })();

  actLoadStates.set(file, { status: 'loading', error: '', promise });
  return promise;
}

export function getActLoadInfo(opera, act) {
  const file = act && act.file ? act.file : '';
  if (!file) return { file: '', status: 'missing', error: '' };
  if (loadedActsCache.has(file)) return { file, status: 'loaded', error: '' };
  const entry = actLoadStates.get(file);
  return {
    file,
    status: (entry && entry.status) || 'idle',
    error: (entry && entry.error) || ''
  };
}

export function getSelectedActLoadInfo(opera) {
  const sceneId = getActiveSceneId();
  const act = opera ? findActMetaBySceneId(opera, sceneId) : null;
  const info = getActLoadInfo(opera, act);
  return { ...info, act, hasScene: Boolean(sceneId) };
}

export function getReaderActState(opera) {
  const info = getSelectedActLoadInfo(opera);
  if (!info.hasScene || info.status === 'loaded') return { ...info, kind: 'loaded' };
  if (info.status === 'error') return { ...info, kind: 'error' };
  return { ...info, kind: 'loading' };
}

/** Той самий стан, але для довільної сцени (потрібно для прев'ю сусідньої сцени). */
function getActStateByScene(opera, sceneId) {
  const act = opera ? findActMetaBySceneId(opera, sceneId) : null;
  if (!act) return { file: '', status: 'loaded', error: '', kind: 'loaded' };
  const info = getActLoadInfo(opera, act);
  if (info.status === 'loaded') return { ...info, kind: 'loaded' };
  if (info.status === 'error') return { ...info, kind: 'error' };
  return { ...info, kind: 'loading' };
}

export function beginThemeTransition() {
  const root = document.documentElement;
  root.classList.add('theme-animating');
  clearTimeout(themeTransitionTimer);
  setThemeTransitionTimer(setTimeout(() => root.classList.remove('theme-animating'), 280));
}

export function syncThemeButtons() {
  document.querySelectorAll('[data-set-theme]').forEach(btn => {
    const active = btn.dataset.setTheme === state.theme;
    btn.setAttribute('aria-pressed', String(active));
    btn.classList.toggle('bg-card', active);
    btn.classList.toggle('text-ink', active);
    btn.classList.toggle('shadow-xs', active);
    btn.classList.toggle('text-muted', !active);
    btn.classList.toggle('hover:text-ink', !active);
  });
  syncHomeThemeButton();
}

export function applyTheme(themeId) {
  const valid = THEMES.find(t => t.id === themeId) || THEMES[0];
  document.documentElement.setAttribute('data-theme', valid.id);
  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) metaTheme.setAttribute('content', valid.metaColor);
  // Манифест визначає фон системного загрузочного екрана PWA: тримаємо його
  // у парі з темою, щоб наступний запуск стартував у тому ж кольорі.
  const manifest = document.getElementById('app-manifest');
  if (manifest) manifest.setAttribute('href', valid.id === 'light' ? './manifest-light.webmanifest' : './manifest.webmanifest');
}

export function isDesktopViewport() {
  return window.innerWidth >= DESKTOP_BREAKPOINT;
}

/** Телефон відрізняємо від планшета за коротшою стороною екрана: так і портрет,
 *  і ландшафт телефона лишаються телефоном, а планшет — планшетом. */
export function isPhoneViewport() {
  return Math.min(window.innerWidth, window.innerHeight) < PHONE_MAX_SHORT_EDGE;
}

export function escapeHTML(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function showToast(message, options = {}) {
  const toast = document.getElementById('toast');
  if (!toast) return;
  const action = options && options.action;
  const duration = Number(options && options.duration) || (action ? 6000 : 2200);
  toast.textContent = '';
  toast.classList.remove('hidden');
  const text = document.createElement('span');
  text.className = 'leading-snug';
  text.textContent = message;
  toast.appendChild(text);
  if (action && action.label && typeof action.onClick === 'function') {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'pointer-events-auto shrink-0 min-h-[44px] px-3 -my-2 rounded-xl border border-paper/20 bg-paper/10 hover:bg-paper/20 text-xs font-bold transition';
    button.textContent = action.label;
    button.addEventListener('click', () => {
      clearTimeout(window.__toastTimer);
      toast.classList.add('hidden');
      action.onClick();
    }, { once: true });
    toast.appendChild(button);
  }
  clearTimeout(window.__toastTimer);
  window.__toastTimer = setTimeout(() => toast.classList.add('hidden'), duration);
}

export async function copyPlainText(text) {
  const value = String(text || '').trim();
  if (!value) return;

  const copyViaTextarea = () => {
    const area = document.createElement('textarea');
    area.value = value;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.top = '-1000px';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.focus();
    area.select();
    let copied = false;
    try {
      copied = document.execCommand('copy');
    } catch (error) {
      copied = false;
    }
    area.remove();
    return copied;
  };

  try {
    let copied = false;
    if (navigator.clipboard && window.isSecureContext) {
      try {
        await navigator.clipboard.writeText(value);
        copied = true;
      } catch (error) {
        copied = false;
      }
    }
    if (!copied) copied = copyViaTextarea();
    if (!copied) throw new Error('copy failed');
    showToast('Скопійовано.');
  } catch (error) {
    showToast('Не вдалося скопіювати.');
  }
}

/**
 * Повертає лише оригінальні слова з виділеного фрагмента.
 * Переклади, номери рядків і ремарки не потрапляють у буфер обміну.
 */
export function selectedLibrettoOriginalText() {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return '';
  const range = selection.getRangeAt(0);
  const isTranslationNode = (node) => {
    const el = node && node.nodeType === 1 ? node : node && node.parentElement;
    return Boolean(el && el.closest && el.closest('.word-translation, .line-translation'));
  };
  // Якщо виділено лише переклад (одного слова, кількох або цілого рядка),
  // даємо скопіювати його без підміни.
  if (isTranslationNode(range.startContainer) && isTranslationNode(range.endContainer)) return '';

  const chips = Array.from(document.querySelectorAll('.word-chip'))
    .filter(chip => range.intersectsNode(chip));
  if (!chips.length) return '';

  const lines = new Map();
  for (const chip of chips) {
    const original = chip.querySelector('.word-original')?.textContent || '';
    const line = chip.closest('[data-line-id]');
    if (!original || !line) continue;
    if (!lines.has(line)) lines.set(line, []);
    lines.get(line).push(original);
  }
  return Array.from(lines.values())
    .map(words => words.join(' '))
    .join('\n')
    .trim();
}

/**
 * =========================================================================
 * 3.1. МЕТАДАНІ: ПЕРЕКЛАД / ОРИГІНАЛ
 * =========================================================================
 * Перемикач змінює лише метадані (назви, ролі, номери, позначки форм).
 * Текст лібрето, ремарки, IPA та переклади слів залишаються незмінними.
 */
export function isOriginalMode() {
  return state.labelMode === 'original';
}

export function pickLabel(obj, ukKey, originalKey) {
  if (!obj) return '';
  const uk = obj[ukKey];
  const original = obj[originalKey];
  return isOriginalMode() ? (original || uk || '') : (uk || original || '');
}

export function pickSecondaryLabel(obj, ukKey, originalKey) {
  if (!obj) return '';
  const primary = pickLabel(obj, ukKey, originalKey);
  const other = isOriginalMode() ? obj[ukKey] : obj[originalKey];
  return other && other !== primary ? other : '';
}

export function getOperaTitle(opera) {
  return pickLabel(opera, 'titleUk', 'titleOriginal');
}

export function getOperaSubtitle(opera) {
  return pickSecondaryLabel(opera, 'titleUk', 'titleOriginal');
}

export function getOperaComposer(opera) {
  return pickLabel(opera, 'composer', 'composerOriginal');
}

export function getOperaLanguage(opera) {
  return pickLabel(opera, 'language', 'languageOriginal');
}

export function getActTitle(act) {
  return pickLabel(act, 'actTitle', 'actTitleOriginal');
}

export function getSceneNumber(scene) {
  return pickLabel(scene, 'numberUk', 'number');
}

export function getSceneTitle(scene) {
  return pickLabel(scene, 'titleUk', 'title');
}

export function getSceneSetting(scene) {
  return pickLabel(scene, 'settingUk', 'settingOriginal') || scene.setting || '';
}

export function getChamberKey(scene) {
  return pickLabel(scene, 'keyUk', 'key') || scene.key || '';
}

export function getChamberTypeLabel(work, short = false) {
  const meta = getChamberTypeMeta(work && work.chamberType);
  return short ? meta.short : meta.label;
}

export function getRoleName(role) {
  return pickLabel(role, 'nameUk', 'name') || role.id;
}

export function getRoleVoice(role) {
  return pickLabel(role, 'voice', 'voiceOriginal');
}

export function getLineSection(line) {
  if (line.piece) {
    const form = pickLabel(line, 'form', 'formOriginal');
    return [line.piece, form].filter(Boolean).join(' · ');
  }
  return pickLabel(line, 'section', 'sectionOriginal');
}

export function normalizePieceText(value) {
  return String(value || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/œ/g, 'oe')
    .replace(/æ/g, 'ae')
    .replace(/ß/g, 'ss')
    .replace(/[^a-z0-9\u0400-\u04ff]+/g, ' ')
    .trim();
}

// Локальні модулі за специфікацією пишуть форму українською («#### № 1 · Арія»),
// тому класифікуємо і латинські, і українські назви. Текст уже нормалізований
// (нижній регістр, без діакритики), тому звіряємо цілі токени, а не `\b`:
// у JavaScript `\b` не працює для кирилиці.
const PIECE_KIND_TOKEN_PATTERNS = {
  recitative: /^(?:recitativ(?:o|e|i)?|recitatif|recit|rezitativ\w*|речитатив.*)$/,
  aria: /^(?:aria|arie|arien|arietta|ariette|arioso|air|cavatina|cavatine|kavatine|canzone|canzonetta|romanza|romanze|romance|cabaletta|couplets|ballad|ballade|ballata|serenade|serenata|strophes?|strofen?|chanson|ronde|song|songs|lied|lieder|арі[яїює].*|аріозо|каватин.*|романс.*|серенад.*|пісн.*|балад.*|куплет.*|рондо|канцон.*|баркарол.*)$/,
  ensemble: /^(?:duett?(?:o|i|ino|ini)?|duets?|duo|terzett?(?:o|i|ino)?|trios?|quartett?(?:o|i|ino)?|quartets?|quatuor|quintett?(?:o|i|ino)?|quintets?|sestett?(?:o|i|ino)?|sextets?|settett?(?:o|i|ino)?|septets?|ottett?(?:o|i|ino)?|octets?|ensembles?|cor[oi]|chor|chore|choren|chorus|choeurs?|choirs?|concertato|finale?|дует.*|дуо|тріо|терцет.*|квартет.*|квінтет.*|секстет.*|септет.*|октет.*|нонет.*|ансамбл.*|хор(?:у|ом|и|ів)?|фінал.*|концертато)$/
};

function classifyPieceText(text) {
  if (!text) return 'other';
  const tokens = text.split(' ').filter(Boolean);
  const hasKind = kind => tokens.some(token => PIECE_KIND_TOKEN_PATTERNS[kind].test(token));
  const isRecit = hasKind('recitative');
  const isAria = hasKind('aria');
  const isEnsemble = hasKind('ensemble');
  const kinds = [isRecit && 'recitative', isAria && 'aria', isEnsemble && 'ensemble'].filter(Boolean);
  if (kinds.length > 1) return 'mixed';
  return kinds[0] || 'other';
}

export function getLinePieceKind(line) {
  // Явна форма рядка важливіша за складну назву номера:
  // «Recitativo ed Aria» з formOriginal: "Aria" — це арія, а не mixed.
  const primary = normalizePieceText([line.formOriginal, line.form].filter(Boolean).join(' '));
  const primaryKind = classifyPieceText(primary);
  if (primaryKind !== 'other') return primaryKind;

  const fields = [line.form, line.formOriginal, line.section, line.sectionOriginal, line.pieceTitle, line.pieceTitleUk, line.piece];
  return classifyPieceText(normalizePieceText(fields.filter(Boolean).join(' ')));
}

export function getLinePieceBlockKey(line) {
  return String(line.pieceId || line.piece || line.section || line.sectionOriginal || line.id || '');
}

export function shouldHideLineByOperaFilter(line) {
  if (state.catalogSection !== 'opera') return false;
  if (state.operaPieceFilter === 'all') return false;
  const kind = getLinePieceKind(line);
  if (kind === 'mixed') return false;
  if (state.operaPieceFilter === 'aria') return kind !== 'aria';
  if (state.operaPieceFilter === 'recitative') return kind !== 'recitative';
  if (state.operaPieceFilter === 'ensemble') return kind !== 'ensemble';
  return false;
}

export function getHiddenBlockLabel(lines, opera) {
  const sample = (lines || [])[0] || {};
  const kind = getLinePieceKind(sample);
  const kindLabel = kind === 'recitative'
    ? 'речитатив'
    : (kind === 'aria'
      ? 'арія'
      : (kind === 'ensemble' ? 'ансамбль' : (pickLabel(sample, 'form', 'formOriginal') || 'номер').toLowerCase()));
  const roleIds = [];
  const seen = new Set();
  (lines || []).forEach(line => (line.roles || []).forEach(roleId => {
    if (!seen.has(roleId)) { seen.add(roleId); roleIds.push(roleId); }
  }));
  const names = roleIds.map(id => getRoleName(getRoleMeta(opera, id))).filter(Boolean);
  const who = names.length ? names.slice(0, 2).join(', ') + (names.length > 2 ? '…' : '') : (pickLabel(sample, 'pieceTitleUk', 'pieceTitle') || '');
  return who ? `--- ${kindLabel} ${who} ---` : `--- ${kindLabel} ---`;
}

export function renderOperaPieceFilterSwitcher() {
  if (state.catalogSection !== 'opera') return '';
  const options = [
    { id: 'all', label: 'Усі' },
    { id: 'aria', label: 'Тільки арії' },
    { id: 'recitative', label: 'Тільки речитативи' },
    { id: 'ensemble', label: 'Тільки ансамблі' }
  ];
  return `
    <div class="inline-flex max-w-full items-center p-1 rounded-xl bg-elevated border border-borderline overflow-x-auto no-scrollbar" role="group" aria-label="Фільтр музичних номерів">
      ${options.map(opt => `
        <button type="button" data-opera-piece-filter="${opt.id}" aria-pressed="${state.operaPieceFilter === opt.id}"
          class="min-h-[44px] shrink-0 px-4 rounded-full text-xs font-semibold transition whitespace-nowrap ${
            state.operaPieceFilter === opt.id ? 'bg-card text-ink shadow-xs' : 'text-muted hover:text-ink'
          }">${opt.label}</button>
      `).join('')}
    </div>
  `;
}

export function buildOperaRenderItems(scene, opera, effectiveRoleId, isRoleMode, options = {}) {
  const items = [];
  const filterPieceId = options.pieceId || '';
  const lines = ((scene && scene.lines) || []).filter(line => !filterPieceId || getLinePieceBlockKey(line) === filterPieceId);
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const lineRoles = line.roles || [];
    const isContextLine = Boolean(line.isStageDirection || line.isTempo);
    const isMyLine = effectiveRoleId === 'all' || lineRoles.includes(effectiveRoleId);
    if (isRoleMode && effectiveRoleId !== 'all' && !isMyLine && !isContextLine) { i++; continue; }
    if (!isRoleMode && !isMyLine && !state.dimOtherRoles && !isContextLine) { i++; continue; }

    const hiddenByFilter = shouldHideLineByOperaFilter(line);
    if (hiddenByFilter) {
      const key = getLinePieceBlockKey(line);
      const block = [];
      while (i < lines.length) {
        const l2 = lines[i];
        const roles2 = l2.roles || [];
        const isContext2 = Boolean(l2.isStageDirection || l2.isTempo);
        const isMy2 = effectiveRoleId === 'all' || roles2.includes(effectiveRoleId);
        if (isRoleMode && effectiveRoleId !== 'all' && !isMy2 && !isContext2) { i++; continue; }
        if (!isRoleMode && !isMy2 && !state.dimOtherRoles && !isContext2) { i++; continue; }
        if (!shouldHideLineByOperaFilter(l2)) break;
        if (getLinePieceBlockKey(l2) !== key) break;
        block.push(l2);
        i++;
      }
      if (block.length) {
        const expanded = expandedHiddenBlocks.has(key);
        items.push({ type: 'hidden-block', key, label: getHiddenBlockLabel(block, opera), lines: block, expanded });
        if (expanded) block.forEach(bl => items.push({ type: 'line', line: bl, isHiddenRevealed: true }));
      }
      continue;
    }

    items.push({ type: 'line', line, isHiddenRevealed: false });
    i++;
  }
  return items;
}

/**
 * Позначає перший видимий рядок кожного номера/секції: бейдж «№ … · Форма»
 * показуємо лише на першій картці блоку, а не на кожній репліці.
 */
function markFirstPieceLines(items) {
  const seen = new Set();
  return items.map(item => {
    if (item.type !== 'line') return item;
    if (item.line.isStageDirection || item.line.isTempo) return item;
    const key = getLinePieceBlockKey(item.line);
    const isPieceFirst = !seen.has(key);
    if (isPieceFirst) seen.add(key);
    return { ...item, isPieceFirst };
  });
}

function renderEmptyNumberCard(variant = 'desktop') {
  const padding = variant === 'desktop' ? 'p-8' : 'p-6';
  return `
    <div class="bg-card border border-borderline rounded-2xl ${padding} text-center space-y-2">
      <div class="text-sm font-semibold text-ink">У цьому номері немає тексту</div>
      <p class="text-xs text-muted">Номер є в модулі, але не містить реплік.</p>
    </div>
  `;
}

function pieceHasLines(scene, pieceId) {
  if (!pieceId) return false;
  return ((scene && scene.lines) || []).some(line => getLinePieceBlockKey(line) === pieceId);
}

export function renderStageDirection(line, sizeClass = '', options = {}) {
  const text = (line.stageDirection || '').trim();
  if (!text) return '';
  const translation = (line.stageDirectionUk || '').trim();
  const tooltipId = `sd-${line.id}`;
  const infoIcon = translation
    ? `<button type="button" class="sd-trigger" aria-label="Переклад ремарки" aria-describedby="${escapeHTML(tooltipId)}" data-sd-toggle>
         i<span role="tooltip" id="${escapeHTML(tooltipId)}" class="sd-tooltip">${escapeHTML(translation)}</span>
       </button>`
    : '';
  const { first, rest } = splitRemarkSentences(text);
  const classes = [
    'remark',
    options.standalone ? 'remark--block' : '',
    options.dimmed ? 'is-dimmed' : ''
  ].filter(Boolean).join(' ');
  const more = rest
    ? `<span class="remark-rest" data-remark-rest hidden> ${escapeHTML(rest)}</span>
       <button type="button" class="remark-toggle" data-remark-toggle aria-expanded="false">показати більше</button>`
    : '';
  return `<div class="${classes}" data-remark>
    <span class="remark-text">${escapeHTML(first)}</span>${more}${infoIcon}
  </div>`;
}

/**
 * Ділить ремарку на перше речення й решту. Ремарка з кількох речень
 * згортається до першого речення + «показати більше».
 */
export function splitRemarkSentences(value) {
  const text = String(value || '').trim();
  if (!text) return { first: '', rest: '' };
  const boundary = /[.!?…]+(?:[»”"')\]]+)?(?=\s+\S)/g;
  let match;
  while ((match = boundary.exec(text))) {
    const end = match.index + match[0].length;
    const before = text.slice(0, match.index);
    const after = text.slice(end);
    const nextChar = (after.match(/^\s+(\S)/) || [])[1] || '';
    if (!nextChar || !/[A-Za-zА-Яа-яІіЇїЄєҐґ0-9«"'(]/.test(nextChar)) continue;
    if (!/[A-ZА-ЯІЇЄҐ]/.test(nextChar)) continue;
    // Не ділимо після ініціалів («М. Литвинець») і скорочень («т. д.»).
    if (/(?:^|\s)[A-Za-zА-ЯІЇЄҐ]\.$/.test(before)) continue;
    const tail = `${before}${match[0]}`;
    if (/(?:^|\s)(?:т|п|ін|див|пор|напр|ім|р|рр|ст|м|см|вул|просп|пл|гл|рис|табл|прим|ред|пер|вид|дод)\.$/i.test(tail)) continue;
    return { first: text.slice(0, end).trim(), rest: after.trim() };
  }
  return { first: text, rest: '' };
}

export function renderTempoMark(line, options = {}) {
  const text = String(line && line.tempo || '').trim();
  if (!text) return '';
  const classes = ['tempo-mark', options.sizeClass || '', options.dimmed ? 'is-dimmed' : ''].filter(Boolean).join(' ');
  return `<div class="${classes}"><span class="tempo-text">${escapeHTML(text)}</span></div>`;
}

/**
 * =========================================================================
 * 3.2. МУЗИЧНІ НОМЕРИ СЦЕН: РОЗБІР, СОРТУВАННЯ ТА ГРУПУВАННЯ
 * =========================================================================
 * Метадані сцени можуть містити номери у двох місцях:
 *   • Faust: title = "N° 14 · Récitatif · N° 14 · Air des bijoux";
 *   • Figaro: number = "Scena prima · N. 1–2", title = "Cinque...".
 * Розбираємо обидва поля, щоб не дублювати номер у списку сцен.
 */
export const SCENE_PIECE_PREFIX_RE = /^(N°|N\.|No\.?|№|Nº)\s*(\d+)(?:\s*([–—−-])\s*(\d+))?/i;

export function tokenizeSceneText(text) {
  const segments = String(text || '')
    .split(/\s+·\s+/)
    .map(part => part.trim())
    .filter(Boolean);
  const leading = [];
  const pieces = [];
  let current = null;

  for (const segment of segments) {
    const match = segment.match(SCENE_PIECE_PREFIX_RE);
    if (match) {
      const start = Number(match[2]);
      const end = match[4] ? Number(match[4]) : start;
      const rest = segment
        .slice(match[0].length)
        .replace(/^[\s.:·\-–—]+/, '')
        .trim();
      current = {
        label: `${match[1]} ${match[2]}${match[4] ? `–${match[4]}` : ''}`,
        key: start === end ? String(start) : `${start}-${end}`,
        start,
        end,
        forms: rest ? [rest] : []
      };
      pieces.push(current);
    } else if (current) {
      current.forms.push(segment);
    } else {
      leading.push(segment);
    }
  }

  return { leading: leading.join(' · '), pieces };
}

export function mergeScenePieces(pieces) {
  const merged = [];
  const byKey = new Map();
  for (const piece of pieces) {
    if (byKey.has(piece.key)) {
      const target = byKey.get(piece.key);
      for (const form of piece.forms) {
        if (form && !target.forms.includes(form)) target.forms.push(form);
      }
    } else {
      const copy = { ...piece, forms: [...piece.forms] };
      byKey.set(piece.key, copy);
      merged.push(copy);
    }
  }
  return merged;
}

function getSceneMetaPieces(scene) {
  const raw = Array.isArray(scene && scene.pieces) ? scene.pieces : [];
  if (!raw.length) return [];
  const original = isOriginalMode();
  return raw.map((piece, index) => {
    const label = String((piece && piece.label) || '').trim();
    const form = String((piece && (original
      ? (piece.formOriginal || piece.form)
      : (piece.form || piece.formOriginal))) || '').trim();
    const match = label.match(SCENE_PIECE_PREFIX_RE);
    if (match) {
      const start = Number(match[2]);
      const end = match[4] ? Number(match[4]) : start;
      return {
        label: `${match[1]} ${match[2]}${match[4] ? `–${match[4]}` : ''}`,
        key: start === end ? String(start) : `${start}-${end}`,
        start,
        end,
        forms: form ? [form] : []
      };
    }
    return { label: '', key: `meta-${index}`, forms: form ? [form] : [] };
  });
}

export function getSceneStructure(scene) {
  const numberText = getSceneNumber(scene);
  const titleText = getSceneTitle(scene);
  const numberParts = tokenizeSceneText(numberText);
  const titleParts = tokenizeSceneText(titleText);
  const pieces = mergeScenePieces([
    ...numberParts.pieces,
    ...titleParts.pieces,
    ...getSceneMetaPieces(scene)
  ]);

  return {
    ordinal: numberParts.leading || (numberParts.pieces.length === 0 ? numberText : ''),
    description: titleParts.leading || (titleParts.pieces.length === 0 ? titleText : ''),
    pieces
  };
}

export function getSceneTitleDisplay(scene) {
  const title = getSceneTitle(scene);
  const seen = new Set();
  const out = [];

  for (const segment of String(title || '').split(/\s+·\s+/)) {
    const match = segment.match(SCENE_PIECE_PREFIX_RE);
    if (!match) {
      out.push(segment);
      continue;
    }
    const start = Number(match[2]);
    const end = match[4] ? Number(match[4]) : start;
    const key = start === end ? String(start) : `${start}-${end}`;
    const rest = segment
      .slice(match[0].length)
      .replace(/^[\s.:·\-–—]+/, '')
      .trim();
    if (seen.has(key)) {
      if (rest) out.push(rest);
      continue;
    }
    seen.add(key);
    out.push(segment);
  }

  return out.join(' · ');
}

export function buildSceneBlocks(scenes) {
  const entries = (scenes || []).map((scene, index) => {
    const info = getSceneStructure(scene);
    const numbers = new Set();
    for (const piece of info.pieces) {
      const from = Math.min(piece.start, piece.end);
      const to = Math.max(piece.start, piece.end);
      for (let value = from; value <= to && value - from < 100; value += 1) {
        numbers.add(value);
      }
    }
    const firstPiece = info.pieces[0] || null;
    return {
      scene,
      index,
      info,
      numbers,
      prefix: firstPiece ? (firstPiece.label.match(/^(N°|N\.|No\.?|№|Nº)/i) || ['N°'])[0] : 'N°'
    };
  });

  // У режимі «За номером» показуємо кожен номер як окремий блок.
  // Один номер = один блок; якщо номер іде через кілька сцен, вони збираються в цей блок.
  // Якщо сцена містить кілька номерів, вона з'явиться у відповідному блоці кожного номера.
  // У режимі «За сценою» кожна сцена лишається окремою карткою
  // в тому порядку, у якому вона йде в лібрето.
  const grouped = new Map();

  if (state.sceneSort === 'number') {
    entries.forEach((entry) => {
      if (entry.numbers.size) {
        [...entry.numbers].sort((a,b)=>a-b).forEach(n => {
          const key = String(n);
          if (!grouped.has(key)) grouped.set(key, []);
          if (!grouped.get(key).some(e => e.scene.id === entry.scene.id)) grouped.get(key).push(entry);
        });
      } else {
        const key = `scene:${entry.index}`;
        if (!grouped.has(key)) grouped.set(key, []);
        grouped.get(key).push(entry);
      }
    });
  } else {
    entries.forEach(entry => grouped.set(entry.index, [entry]));
  }

  const blocks = [...grouped.values()].map(groupEntries => {
    groupEntries.sort((a, b) => a.index - b.index);
    const numbers = [...new Set(groupEntries.flatMap(entry => [...entry.numbers]))].sort((a, b) => a - b);
    const min = numbers.length ? numbers[0] : Number.POSITIVE_INFINITY;
    const max = numbers.length ? numbers[numbers.length - 1] : Number.POSITIVE_INFINITY;
    const contiguous = numbers.every((value, index) => index === 0 || value === numbers[index - 1] + 1);
    const prefix = groupEntries[0].prefix || 'N°';
    const label = numbers.length === 0
      ? ''
      : numbers.length === 1
        ? `${prefix} ${numbers[0]}`
        : contiguous
          ? `${prefix} ${min}–${max}`
          : `${prefix} ${numbers.join(', ')}`;

    return {
      key: numbers.join(','),
      label,
      entries: groupEntries,
      sortStart: min,
      firstIndex: groupEntries[0].index
    };
  });

  blocks.sort((a, b) => {
    if (state.sceneSort === 'number') {
      return (a.sortStart - b.sortStart) || (a.firstIndex - b.firstIndex);
    }
    return a.firstIndex - b.firstIndex;
  });

  for (const block of blocks) {
    block.entries.sort((a, b) => a.index - b.index);
  }

  return blocks;
}

export function getLineNumberValue(line) {
  const match = String(line && (line.piece || line.section || line.sectionOriginal || '') || '')
    .match(SCENE_PIECE_PREFIX_RE);
  if (!match) return null;
  const value = Number(match[2]);
  return Number.isFinite(value) ? value : null;
}

function numberPieceLabel(line, fallback = '') {
  const form = line.form || line.formOriginal || line.pieceTitle || line.pieceTitleUk || fallback;
  return String(form || '').trim();
}

function lineIncipit(line, maxWords = 4) {
  const text = String((line && (line.sourceText || line.text || '')) || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return '';
  const words = text.split(' ').filter(Boolean);
  const slice = words.slice(0, maxWords).join(' ');
  const trimmed = slice.replace(/[.,;:!?…"'»”’)\]]+$/, '').trim();
  return words.length > maxWords ? `${trimmed}…` : slice;
}

function numberPieceKindLabel(kind, fallback) {
  if (kind === 'recitative') return 'Речитатив';
  if (kind === 'aria') return 'Арія';
  if (kind === 'ensemble') return 'Ансамбль';
  if (kind === 'mixed') return 'Змішаний номер';
  return fallback || 'Номер';
}

/**
 * Нова модель режиму «За номером»:
 * акт розбивається на музичні шматки за рядками (pieceId/form), після чого
 * кожен N° стає розкривним блоком із окремими підблоками (речитатив/арія/ансамбль).
 * Речитатив без N° приєднується до наступного номера.
 */
export function buildNumberPieceGroups(scenes, actData) {
  const metaBySceneId = new Map((scenes || []).map(scene => [scene.id, scene]));
  const dataScenes = (actData && actData.scenes) || [];
  const orderedScenes = dataScenes.length
    ? dataScenes
    : (scenes || []).map(scene => ({ id: scene.id, lines: [] }));
  const ordinalBySceneId = new Map();
  for (const scene of (scenes || [])) {
    ordinalBySceneId.set(scene.id, getSceneStructure(scene).ordinal || '');
  }

  const makeEmptyPieceSegment = (piece, scene) => {
    const lineMeta = {
      piece: piece.piece || '',
      form: piece.form || '',
      formOriginal: piece.formOriginal || piece.form || '',
      pieceTitle: piece.pieceTitle || '',
      pieceTitleUk: piece.pieceTitleUk || '',
      section: piece.section || '',
      sectionOriginal: piece.sectionOriginal || piece.section || ''
    };
    return {
      key: piece.key,
      number: getLineNumberValue(lineMeta),
      sceneId: scene.id,
      sceneOrdinal: ordinalBySceneId.get(scene.id) || '',
      firstLineId: '',
      lines: [],
      form: numberPieceLabel(lineMeta),
      kind: getLinePieceKind(lineMeta),
      incipit: '',
      isEmptyNumber: true
    };
  };

  const segments = [];
  for (const scene of orderedScenes) {
    const allLines = scene.lines || [];
    const emptyPieces = (scene.emptyPieces || [])
      .slice()
      .sort((a, b) => (Number(a.atLine) || 0) - (Number(b.atLine) || 0));
    let nextEmptyIndex = 0;
    const emitEmptyPiecesUpTo = (lineIndex) => {
      while (nextEmptyIndex < emptyPieces.length
        && (Number(emptyPieces[nextEmptyIndex].atLine) || 0) <= lineIndex) {
        segments.push(makeEmptyPieceSegment(emptyPieces[nextEmptyIndex], scene));
        nextEmptyIndex += 1;
      }
    };

    let currentKey = null;
    let current = null;
    for (let lineIndex = 0; lineIndex < allLines.length; lineIndex += 1) {
      emitEmptyPiecesUpTo(lineIndex);
      const line = allLines[lineIndex];
      if (line.isStageDirection || line.isTempo) continue;
      const key = getLinePieceBlockKey(line);
      const number = getLineNumberValue(line);
      if (key !== currentKey) {
        current = {
          key,
          number,
          sceneId: scene.id,
          sceneOrdinal: ordinalBySceneId.get(scene.id) || '',
          firstLineId: line.id,
          lines: [],
          form: numberPieceLabel(line),
          kind: getLinePieceKind(line),
          incipit: lineIncipit(line)
        };
        segments.push(current);
        currentKey = key;
      } else if (current && current.number === null && number !== null) {
        current.number = number;
      }
      if (current) current.lines.push(line);
    }
    emitEmptyPiecesUpTo(Number.POSITIVE_INFINITY);
  }

  const groups = new Map();
  const pending = [];
  let fallbackNumber = 0;
  for (const segment of segments) {
    if (segment.number === null) {
      pending.push(segment);
      continue;
    }
    const key = String(segment.number);
    if (!groups.has(key)) groups.set(key, { key, number: segment.number, pieces: [] });
    for (const piece of pending) groups.get(key).pieces.push(piece);
    pending.length = 0;
    groups.get(key).pieces.push(segment);
  }
  if (pending.length) {
    // Речитативи/блоки без номера перед першим N° — окремий блок на початку.
    fallbackNumber -= 1;
    const key = `pre:${Math.abs(fallbackNumber)}`;
    groups.set(key, { key, number: fallbackNumber, pieces: pending, label: 'Речитатив / вступ' });
  }

  return [...groups.values()]
    .sort((a, b) => a.number - b.number)
    .map(group => ({
      ...group,
      label: group.label || `N° ${group.number}`,
      firstIndex: (group.pieces[0] && orderedScenes.findIndex(scene => scene.id === group.pieces[0].sceneId)) || 0
    }));
}

function renderNumberPieceButton(piece, options, groupKey) {
  const { variant, activeSceneId, operaId } = options;
  const isDesktop = variant === 'desktop';
  const isActive = piece.sceneId === activeSceneId
    && state.pieceView
    && state.pieceView.pieceId === piece.key
    && state.pieceView.sceneId === piece.sceneId;
  const kindLabel = numberPieceKindLabel(piece.kind, piece.form);
  const name = piece.form || (piece.isEmptyNumber ? 'Без назви' : kindLabel);
  const incipit = piece.incipit || '';
  const targetAttrs = `data-scene-piece-target="${escapeHTML(piece.key)}" data-scene-line-target="${escapeHTML(piece.firstLineId)}" data-piece-kind-label="${escapeHTML(kindLabel)}" data-piece-form-label="${escapeHTML(piece.form || '')}" data-piece-incipit="${escapeHTML(incipit || name)}"`;
  const dataAttrs = isDesktop
    ? `data-select-opera="${escapeHTML(operaId || '')}" data-select-scene="${escapeHTML(piece.sceneId)}" ${targetAttrs}`
    : `data-scene-id="${escapeHTML(piece.sceneId)}" ${targetAttrs}`;
  const cardClass = isDesktop
    ? `w-full text-left px-3 py-2.5 rounded-xl border transition ${
        isActive ? 'bg-card border-accent shadow-xs' : 'bg-transparent border-borderline/60 hover:bg-card/80'
      }`
    : `w-full text-left p-3.5 rounded-xl border transition ${
        isActive ? 'bg-card border-accent shadow-xs' : 'bg-card border-borderline hover:border-accent/50'
      }`;

  return `
    <button type="button" ${dataAttrs} data-number-group="${escapeHTML(groupKey)}" class="${cardClass}">
      <div class="flex items-center justify-between gap-2">
        ${piece.sceneOrdinal
          ? `<span class="text-xs font-semibold ${isActive ? 'text-accent' : 'text-muted'}">${escapeHTML(piece.sceneOrdinal)}</span>`
          : '<span class="text-xs text-muted">—</span>'}
      </div>
      <div class="font-serif ${isDesktop ? 'text-sm' : 'text-base'} font-medium text-ink mt-1 leading-snug">${escapeHTML(name)}</div>
      ${incipit ? `<div class="text-[11px] text-muted mt-1 leading-snug">${escapeHTML(incipit)}</div>` : ''}
    </button>
  `;
}

function renderNumberPieceBlockList(groups, options) {
  return groups.map(group => {
    const pieceCount = group.pieces.length;
    return `
      <div class="mb-1.5">
        <div class="flex items-center justify-between gap-2 px-1.5 pt-0.5 pb-1">
          <span class="text-[10px] font-bold uppercase tracking-wide text-gold">${escapeHTML(group.label)}</span>
          ${pieceCount > 1 ? `<span class="text-[10px] text-muted">${pieceCount} ${pluralUk(pieceCount, 'блок', 'блоки', 'блоків')}</span>` : ''}
        </div>
        <div class="space-y-1.5">${group.pieces.map(piece => renderNumberPieceButton(piece, options, group.key)).join('')}</div>
      </div>
    `;
  }).join('');
}

export function renderSceneSortSwitcher() {
  const options = [
    { id: 'scene', label: 'За сценою', hint: 'Порядок сцен як у лібрето, без об’єднання' },
    { id: 'number', label: 'За номером', hint: 'Номери з окремими речитативами та творами' }
  ];
  return `
    <div class="inline-flex items-center p-0.5 rounded-lg bg-elevated border border-borderline" role="group" aria-label="Порядок сцен">
      ${options.map(option => `
        <button type="button" data-scene-sort="${option.id}" aria-pressed="${state.sceneSort === option.id}" title="${option.hint}" class="px-2 py-1 rounded-md text-[11px] font-semibold transition ${
          state.sceneSort === option.id ? 'bg-card text-ink shadow-xs' : 'text-muted hover:text-ink'
        }">${option.label}</button>
      `).join('')}
    </div>
  `;
}

export function renderReadingModeSwitcher() {
  const options = [
    { id: 'all', label: 'Усі репліки', hint: 'Показувати всі репліки в порядку лібрето' },
    { id: 'role', label: 'По партіях', hint: 'Показувати лише репліки обраної партії підряд' }
  ];
  return `
    <div class="inline-flex items-center p-0.5 rounded-lg bg-elevated border border-borderline" role="group" aria-label="Режим читання">
      ${options.map(option => `
        <button type="button" data-read-mode="${option.id}" aria-pressed="${state.readMode === option.id}" title="${option.hint}" class="min-h-[44px] px-3 py-1.5 rounded-md text-[11px] font-semibold transition ${
          state.readMode === option.id ? 'bg-card text-ink shadow-xs' : 'text-muted hover:text-ink'
        }">${option.label}</button>
      `).join('')}
    </div>
  `;
}

export function renderSceneCardButton(entry, options) {
  const { scene, info } = entry;
  const { variant, activeSceneId, showPieceBadges, operaId } = options;
  const isActive = scene.id === activeSceneId;
  const isDesktop = variant === 'desktop';
  const pieces = info.pieces || [];
  const mainParts = showPieceBadges
    ? pieces.flatMap(piece => piece.forms)
    : pieces.flatMap(piece => piece.forms);
  if (info.description) mainParts.push(info.description);
  const mainText = Array.from(new Set(mainParts.filter(Boolean))).join(' · ');

  const cardClass = isDesktop
    ? `w-full text-left px-3 py-2.5 rounded-xl border transition ${
        isActive ? 'bg-card border-accent shadow-xs' : 'bg-transparent border-transparent hover:bg-card/80'
      }`
    : `scene-card w-full text-left p-3.5 bg-card border rounded-xl transition ${
        isActive ? 'border-accent shadow-xs' : 'border-borderline hover:border-accent/50'
      }`;

  const piecePillClass = isDesktop
    ? 'inline-flex items-center px-1.5 py-0.5 rounded bg-goldSoft text-gold border border-gold/25 text-[10px] font-bold'
    : 'inline-flex items-center px-2 py-0.5 rounded bg-goldSoft text-gold border border-gold/25 text-[10px] font-bold';

  const dataAttrs = isDesktop
    ? `data-select-opera="${escapeHTML(operaId || '')}" data-select-scene="${escapeHTML(scene.id)}"`
    : `data-scene-id="${escapeHTML(scene.id)}"`;

  // У режимі «За сценою» (showPieceBadges) усі N° показуємо під назвою,
  // щоб другий/третій номер не «падав» окремо вниз від верхнього рядка.
  const pieceBadges = showPieceBadges ? pieces.filter(piece => piece.label) : [];

  return `
    <button type="button" ${dataAttrs} class="${cardClass}">
      <div class="flex items-center justify-between gap-2">
        ${info.ordinal
          ? `<span class="text-xs font-semibold ${isActive ? 'text-accent' : 'text-muted'}">${escapeHTML(info.ordinal)}</span>`
          : '<span class="text-xs text-muted">—</span>'}
      </div>
      ${mainText ? `<div class="font-serif ${isDesktop ? 'text-sm' : 'text-base'} font-medium text-ink mt-1 leading-snug">${escapeHTML(mainText)}</div>` : ''}
      ${pieceBadges.length ? `
        <div class="mt-1.5 flex flex-wrap gap-1">
          ${pieceBadges.map(piece => `<span class="${piecePillClass}">${escapeHTML(piece.label)}</span>`).join('')}
        </div>
      ` : ''}
    </button>
  `;
}

/** Підпис під назвою дії: у режимі сцен — кількість сцен, у режимі номерів — кількість номерів (разом із речитативами). */
function getActCountLabel(opera, act) {
  const sceneCount = (act.scenes || []).length;
  if (state.sceneSort !== 'number') {
    return `${sceneCount} ${pluralUk(sceneCount, 'сцена', 'сцени', 'сцен')}`;
  }
  if (sceneCount === 0) {
    return `0 ${pluralUk(0, 'номер', 'номери', 'номерів')}`;
  }
  const info = getActLoadInfo(opera, act);
  const actData = act && act.file ? loadedActsCache.get(act.file) : null;
  if (info.status === 'loaded' && actData) {
    const numberCount = buildNumberPieceGroups(act.scenes || [], actData).length;
    return `${numberCount} ${pluralUk(numberCount, 'номер', 'номери', 'номерів')}`;
  }
  if (info.status === 'error') return '—';
  return '…';
}

export function isActExpanded(opera, act, actIndexInList) {
  const key = `${opera.id}:${act.actIndex}`;
  if (actExpandState.has(key)) return Boolean(actExpandState.get(key));
  const selected = String(state.selectedSceneId || '');
  const hasSelected = (act.scenes || []).some(scene => scene.id === selected);
  if (hasSelected) return true;
  const anyHasSelected = (opera.acts || []).some(a => (a.scenes || []).some(scene => scene.id === selected));
  if (!anyHasSelected && actIndexInList === 0) return true;
  return false;
}

export function renderSceneBlockList(scenes, options = {}) {
  const variant = options.variant || 'desktop';

  if (state.sceneSort === 'number' && options.actData) {
    const numberGroups = buildNumberPieceGroups(scenes, options.actData);
    const sceneMap = new Map();
    for (const scene of (scenes || [])) {
      sceneMap.set(scene.id, getSceneStructure(scene).ordinal || '');
    }
    return renderNumberPieceBlockList(numberGroups, {
      ...options,
      variant,
      sceneMap
    });
  }

  const groups = buildSceneBlocks(scenes);

  return groups.map(block => {
    const hasNumber = Boolean(block.key);
    const isNumberMode = state.sceneSort === 'number';
    const isGrouped = block.entries.length > 1 && hasNumber;
    const showAsNumberBlock = isNumberMode && hasNumber;
    const cards = block.entries.map(entry => renderSceneCardButton(entry, {
      variant,
      activeSceneId: options.activeSceneId || '',
      showPieceBadges: !(isGrouped || showAsNumberBlock),
      operaId: options.operaId || ''
    })).join('');

    if (!isGrouped && !showAsNumberBlock) return cards;

    return `
      <div class="mb-1.5 rounded-xl border border-gold/30 bg-goldSoft/25 p-1.5">
        <div class="flex items-center justify-between gap-2 px-1.5 pt-0.5 pb-1">
          <span class="text-[10px] font-bold uppercase tracking-wide text-gold">${escapeHTML(block.label)}</span>
          <span class="text-[10px] text-muted">${block.entries.length} ${pluralUk(block.entries.length, 'сцена', 'сцени', 'сцен')}</span>
        </div>
        <div class="space-y-1 border-l-2 border-gold/25 ml-1.5 pl-1.5">${cards}</div>
      </div>
    `;
  }).join('');
}

export function pluralUk(number, one, few, many) {
  const mod10 = number % 10;
  const mod100 = number % 100;
  if (mod10 === 1 && mod100 !== 11) return one;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few;
  return many;
}

export function normalizeSearch(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[’‘ʼ`´]/g, "'")
    .replace(/[‐‑‒–—−]/g, '-')
    .replace(/[·•]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeSearchWithMap(value) {
  const source = String(value || '');
  let flat = '';
  const map = [];
  for (let i = 0; i < source.length; i += 1) {
    const piece = source[i]
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[’‘ʼ`´]/g, "'")
      .replace(/[‐‑‒–—−]/g, '-');
    for (const ch of piece) {
      flat += ch;
      map.push(i);
    }
  }
  return { flat, map, source };
}

export function makeSearchSnippet(text, query, radius = 68) {
  const { flat, map, source } = normalizeSearchWithMap(String(text || '').replace(/\s+/g, ' ').trim());
  if (!source) return '';
  const flatQuery = normalizeSearch(query).replace(/\s+/g, ' ');
  const at = flatQuery ? flat.indexOf(flatQuery) : -1;
  if (at < 0) return escapeHTML(source.slice(0, radius * 2) + (source.length > radius * 2 ? '…' : ''));
  const start = Math.max(0, map[at] - radius);
  const end = Math.min(source.length, (map[at + flatQuery.length - 1] || map[at]) + 1 + radius);
  const hitEnd = (map[at + flatQuery.length - 1] || map[at]) + 1;
  return `${start > 0 ? '…' : ''}${escapeHTML(source.slice(start, map[at]))}<mark>${escapeHTML(source.slice(map[at], hitEnd))}</mark>${escapeHTML(source.slice(hitEnd, end))}${end < source.length ? '…' : ''}`;
}

export function isChamberWork(work) {
  return Boolean(work && work.kind === 'chamber');
}

export function getChamberTypeMeta(type) {
  return CHAMBER_TYPES.find(item => item.id === type) || CHAMBER_TYPES[1];
}

export function getWorkById(workId) {
  return (DB.operas || []).find(work => work.id === workId) || null;
}

// Локальні модулі живуть у тій самій БД, що й вбудований каталог: опера
// потрапляє до «Опер», камерний твір — до «Камерного вокалу».
export function getOperas() {
  return (DB.operas || []).filter(work => work && !isChamberWork(work));
}

/** Твори, де нещодавно відкриті стоять першими, решта — у порядку каталогу. */
function sortWorksByRecent(works) {
  const order = new Map(getRecent().map((entry, index) => [entry.workId, index]));
  return works
    .map((work, index) => ({ work, index, recentIndex: order.has(work.id) ? order.get(work.id) : Infinity }))
    .sort((a, b) => (a.recentIndex - b.recentIndex) || (a.index - b.index))
    .map(item => item.work);
}

export function getOperasByRecent() {
  return sortWorksByRecent(getOperas());
}

export function getChamberWorksByRecent() {
  return sortWorksByRecent(getChamberWorks());
}

export function getChamberWorks() {
  return (DB.operas || []).filter(work => work && isChamberWork(work));
}

export function getLocalWorks() {
  return (DB.operas || []).filter(work => work && work.local);
}

export function getLocalOperas() {
  return getLocalWorks().filter(work => !isChamberWork(work));
}

export function getLocalChamberWorks() {
  return getLocalWorks().filter(isChamberWork);
}

// «Моя бібліотека» = локальні .md-модулі + завантажені публічні твори.
export function getLibraryWorks() {
  return (DB.operas || []).filter(work => work && isInLibrary(work));
}

export function getLibraryOperas() {
  return getLibraryWorks().filter(work => !isChamberWork(work));
}

export function getLibraryChamberWorks() {
  return getLibraryWorks().filter(isChamberWork);
}

export function getSelectedChamberWork() {
  const selected = (DB.operas || []).find(work => work && work.id === state.selectedChamberId && isChamberWork(work));
  if (selected) return selected;
  const works = getChamberWorks();
  return works[0] || null;
}

export function getSelectedOpera() {
  if (state.catalogSection === 'chamber') return getSelectedChamberWork();
  const selected = (DB.operas || []).find(work => work && work.id === state.selectedOperaId && !isChamberWork(work));
  return selected || getOperas()[0] || null;
}

export function getActiveSceneId() {
  return state.catalogSection === 'chamber' ? state.selectedChamberSceneId : state.selectedSceneId;
}

export function setActiveSceneId(sceneId) {
  if (state.catalogSection === 'chamber') state.selectedChamberSceneId = sceneId;
  else state.selectedSceneId = sceneId;
}

export function getWorkSceneIds(work) {
  return (work && work.acts || []).flatMap(act => (act.scenes || []).map(scene => scene.id));
}

export function getChamberNumbers(work) {
  return (work && work.acts || []).flatMap(act => act.scenes || []);
}

export function getChamberSelectionIds(workId) {
  return new Set(chamberState.selections[workId] || []);
}

export function getChamberWorksWithSelections(workList = getChamberWorks()) {
  return (workList || [])
    .map(work => ({ work, count: getChamberSelectionIds(work.id).size }))
    .filter(item => item.count > 0);
}

export function setChamberBucket(bucket, workId, ids) {
  const clean = Array.from(new Set((ids || []).filter(Boolean)));
  if (clean.length) chamberState[bucket][workId] = clean;
  else delete chamberState[bucket][workId];
  persistChamberState();
}

export function getChamberSelectionNumbers(work) {
  const selection = getChamberSelectionIds(work.id);
  return getChamberNumbers(work).filter(scene => selection.has(scene.id));
}

export function getChamberNavigation(work) {
  if (getEffectiveChamberView() === 'selection') return getChamberSelectionNumbers(work);
  return getChamberNumbers(work);
}

export function getChamberDisplayNumbers(work) {
  if (getEffectiveChamberView() === 'selection') return getChamberSelectionNumbers(work);
  return getChamberNumbers(work);
}

export function pruneChamberState() {
  if (!catalogLoadedFromServer) return;
  const validByWork = new Map();
  (DB.operas || []).filter(work => work && isChamberWork(work)).forEach(work => validByWork.set(work.id, new Set(getWorkSceneIds(work))));
  let changed = false;

  const source = chamberState.selections;
  for (const workId of Object.keys(source)) {
    const valid = validByWork.get(workId);
    const filtered = (source[workId] || []).filter(sceneId => valid && valid.has(sceneId));
    if (!valid || filtered.length !== (source[workId] || []).length) {
      if (filtered.length) source[workId] = filtered;
      else delete source[workId];
      changed = true;
    }
  }

  if (changed) persistChamberState();
}

export function getSelectedScene() {
  const opera = getSelectedOpera();
  if (!opera) return { id: 'empty-scene', number: '—', numberUk: '—', title: 'Каталог порожній', titleUk: 'Каталог порожній', lines: [] };
  const activeSceneId = getActiveSceneId();
  const actMeta = findActMetaBySceneId(opera, activeSceneId);
  const actTitle = actMeta ? actMeta.actTitle : '';
  const actTitleOriginal = actMeta ? (actMeta.actTitleOriginal || actMeta.actTitle) : '';

  const cachedAct = actMeta && actMeta.file ? loadedActsCache.get(actMeta.file) : null;
  for (const actData of [state.currentLoadedAct, cachedAct]) {
    if (!actData || !Array.isArray(actData.scenes)) continue;
    const fullScene = actData.scenes.find(sc => sc.id === activeSceneId);
    if (fullScene) return { ...fullScene, actTitle, actTitleOriginal, actMeta };
  }

  if (actMeta && Array.isArray(actMeta.scenes) && actMeta.scenes.length > 0) {
    const metaScene = actMeta.scenes.find(sc => sc.id === activeSceneId) || actMeta.scenes[0];
    return { ...metaScene, actTitle, actTitleOriginal, actMeta, lines: metaScene.lines || [] };
  }

  return {
    id: 'empty-scene',
    number: '—',
    numberUk: '—',
    title: 'Сцен у цій дії ще немає',
    titleUk: 'Сцен у цій дії ще немає',
    tempoNote: '',
    setting: 'Додайте сцени в JSON-файл цієї дії, щоб почати роботу.',
    settingOriginal: 'Додайте сцени в JSON-файл цієї дії, щоб почати роботу.',
    actTitle,
    actTitleOriginal,
    actMeta,
    lines: []
  };
}

export function getRoleMeta(opera, roleId) {
  const found = (opera.roles || []).find(r => r.id === roleId);
  return found || { id: roleId, name: roleId.toUpperCase(), nameUk: roleId, voice: '' };
}

export function getPresentRoleIds(scene) {
  const present = [];
  const seen = new Set();
  ((scene && scene.lines) || []).forEach(line => {
    (line.roles || []).forEach(roleId => {
      if (!seen.has(roleId)) {
        seen.add(roleId);
        present.push(roleId);
      }
    });
  });
  return present;
}

export function getChamberRoleChoiceIds(work, presentRoleIds = []) {
  const ids = new Set();
  ((work && work.roles) || []).forEach(role => {
    if (role && role.id) ids.add(role.id);
  });
  (presentRoleIds || []).forEach(roleId => {
    if (roleId) ids.add(roleId);
  });
  return ids;
}

export function getEffectiveRoleId(scene) {
  const present = getPresentRoleIds(scene);
  if (state.readMode === 'role') {
    return present.includes(state.selectedRoleId) ? state.selectedRoleId : (present[0] || 'all');
  }
  return state.selectedRoleId !== 'all' && present.includes(state.selectedRoleId) ? state.selectedRoleId : 'all';
}

export function getOperaSceneNav(opera, sceneId) {
  const flat = [];
  (opera.acts || []).forEach(act => {
    (act.scenes || []).forEach(sc => flat.push({ ...sc, actMeta: act }));
  });
  const idx = flat.findIndex(s => s.id === sceneId);
  return {
    prev: idx > 0 ? flat[idx - 1] : null,
    next: idx >= 0 && idx < flat.length - 1 ? flat[idx + 1] : null,
    index: idx,
    total: flat.length
  };
}

function getReaderSequence(work, sceneId) {
  if (!work) return [];
  const flat = isChamberWork(work)
    ? getChamberNavigation(work)
    : (work.acts || []).flatMap(act => (act.scenes || []).map(sc => ({ ...sc, actMeta: act })));
  const idx = flat.findIndex(sc => sc.id === sceneId);
  return { flat, index: idx, prev: idx > 0 ? flat[idx - 1] : null, next: idx >= 0 && idx < flat.length - 1 ? flat[idx + 1] : null };
}

export function renderSceneNavButtons(work, scene, variant = 'mobile') {
  const nav = getReaderSequence(work, scene?.id);
  if (!nav.prev && !nav.next) return '';
  const isDesktop = variant === 'desktop';
  const btnBase = isDesktop
    ? 'min-h-[44px] px-4 py-2.5 rounded-xl border text-sm font-semibold transition flex items-center gap-2'
    : 'min-h-[42px] px-3 py-2 rounded-xl border text-xs font-semibold transition flex items-center gap-2';
  const labelFor = (sc) => {
    const num = getSceneNumber(sc);
    const title = getSceneTitleDisplay(sc);
    return { num: num || 'Сцена', title: title || '' };
  };
  const prev = nav.prev ? labelFor(nav.prev) : null;
  const next = nav.next ? labelFor(nav.next) : null;
  return `
    <div class="flex items-stretch justify-between gap-2 pt-3 mt-2 border-t border-borderline/60 ${isDesktop ? 'mt-4' : ''}">
      ${nav.prev ? `
        <button type="button" data-nav-scene="${escapeHTML(nav.prev.id)}" class="${btnBase} bg-card border-borderline text-ink hover:border-accent/40 hover:bg-elevated max-w-[48%]">
          <span aria-hidden="true">←</span>
          <span class="truncate text-left"><span class="block text-[10px] font-bold uppercase text-muted">Попередній номер</span><span class="block truncate">${escapeHTML(prev.num)}</span>${prev.title ? `<span class="block truncate text-[10px] text-muted font-normal">${escapeHTML(prev.title)}</span>` : ''}</span>
        </button>
      ` : '<span></span>'}
      ${nav.next ? `
        <button type="button" data-nav-scene="${escapeHTML(nav.next.id)}" class="${btnBase} bg-card border-borderline text-ink hover:border-accent/40 hover:bg-elevated ml-auto max-w-[48%] text-right">
          <span class="truncate text-right"><span class="block text-[10px] font-bold uppercase text-muted">Наступний номер</span><span class="block truncate">${escapeHTML(next.num)}</span>${next.title ? `<span class="block truncate text-[10px] text-muted font-normal">${escapeHTML(next.title)}</span>` : ''}</span>
          <span aria-hidden="true">→</span>
        </button>
      ` : ''}
    </div>
  `;
}

export function getChamberRenderItems(scene, work, effectiveRoleId, isRoleMode) {
  const items = [];
  const lines = (scene && scene.lines) || [];
  lines.forEach(line => {
    const lineRoles = line.roles || [];
    const isContextLine = Boolean(line.isStageDirection || line.isTempo);
    const isMyLine = effectiveRoleId === 'all' || lineRoles.includes(effectiveRoleId);
    if (isRoleMode && effectiveRoleId !== 'all' && !isMyLine && !isContextLine) return;
    if (!isRoleMode && effectiveRoleId !== 'all' && !isMyLine && !state.dimOtherRoles && !isContextLine) return;
    items.push({ type: 'line', line, isHiddenRevealed: false, isMyLine });
  });
  return items;
}

/**
 * Чи є в сцені хоч якийсь переклад (послівний або рядковий).
 * Якщо немає — це одномовний текст без перекладу: його показуємо звичайною
 * прозою, без окремих «чипів» слів і без картки слова.
 */
export function sceneHasTranslation(scene) {
  return ((scene && scene.lines) || []).some(line => {
    if (String(line.meaning || '').trim()) return true;
    return (line.words || []).some(word => String(word.literal || '').trim());
  });
}

function renderWordFactMark(word) {
  return word && word.fact && String(word.fact).trim()
    ? '<span class="word-fact-mark" aria-hidden="true">✦</span>'
    : '';
}

function renderPlainLineWords(line) {
  return (line.words || []).map(word => {
    const hasNote = Boolean(word.note && word.note.trim().length > 0);
    return `<span class="${hasNote ? 'has-note-underline' : ''}">${escapeHTML(word.text)}${renderWordFactMark(word)}</span>`;
  }).join(' ');
}

export function getFlattenedSceneWords(scene) {
  const list = [];
  const opera = getSelectedOpera();
  let lines;
  if (state.catalogSection === 'opera' && scene && Array.isArray(scene.lines)) {
    const effectiveRoleId = getEffectiveRoleId(scene);
    const isRoleMode = state.readMode === 'role';
    lines = [];
    const activePiece = (state.pieceView && state.pieceView.sceneId === scene.id) ? state.pieceView : null;
    buildOperaRenderItems(scene, opera, effectiveRoleId, isRoleMode, { pieceId: activePiece ? activePiece.pieceId : '' }).forEach(item => {
      if (item.type === 'line') lines.push(item.line);
    });
  } else if (state.catalogSection === 'chamber' && scene && Array.isArray(scene.lines)) {
    const effectiveRoleId = getEffectiveRoleId(scene);
    const isRoleMode = state.readMode === 'role';
    lines = [];
    getChamberRenderItems(scene, opera, effectiveRoleId, isRoleMode).forEach(item => {
      if (item.type === 'line') lines.push(item.line);
    });
  } else {
    lines = (scene && scene.lines) || [];
  }
  lines.forEach(line => {
    (line.words || []).forEach(word => {
      list.push({
        ...word,
        lineNum: line.num,
        lineMeaning: line.meaning,
        lineRoles: line.roles || []
      });
    });
  });
  return list;
}

export function getSceneStatusMeta(sceneId) {
  const status = state.progress[sceneId];
  if (status === 'learned') {
    return { label: 'Вивчено', badgeClass: 'bg-emerald-500/15 text-emerald-700 border-emerald-500/30', dotClass: 'bg-emerald-500' };
  }
  if (status === 'in_progress') {
    return { label: 'В роботі', badgeClass: 'bg-goldSoft text-gold border-gold/30', dotClass: 'bg-gold' };
  }
  return { label: 'Нова', badgeClass: 'bg-elevated text-muted border-borderline', dotClass: 'bg-muted/60' };
}

export function collectSearchResults(query) {
  const q = normalizeSearch(query);
  if (!q) return [];
  const results = [];
  const localMode = state.catalogSection === 'local' || state.returnToLocal;
  const searchWorks = state.catalogSection === 'local'
    ? getLibraryWorks()
    : state.catalogSection === 'chamber'
      ? (localMode ? getLibraryChamberWorks() : getChamberWorks())
      : (localMode ? getLibraryOperas() : getOperas());

  for (const op of searchWorks) {
    const chamber = isChamberWork(op);
    const typeLabel = getChamberTypeLabel(op, true);
    const localPrefix = op.local ? 'Локальний · ' : (isWorkDownloaded(op.id) ? 'Завантажений · ' : '');
    const operaHaystack = normalizeSearch([
      op.titleUk, op.titleOriginal, op.composer, op.composerOriginal,
      op.language, op.languageOriginal, op.catalogNumber,
      ...(op.roles || []).flatMap(r => [r.name, r.nameUk, r.voice, r.voiceOriginal])
    ].join(' '));
    if (operaHaystack.includes(q)) {
      results.push({
        kind: chamber ? 'chamber-work' : 'opera',
        operaId: op.id,
        sceneId: ((op.acts || [])[0]?.scenes || [])[0]?.id || '',
        lineId: '',
        label: `${localPrefix}${chamber ? typeLabel : 'Опера'}`,
        title: getOperaTitle(op),
        meta: getOperaComposer(op),
        snippet: makeSearchSnippet(`${getOperaTitle(op)} · ${getOperaComposer(op)} · ${getOperaLanguage(op)}`, q)
      });
    }

    for (const act of (op.acts || [])) {
      for (const sc of (act.scenes || [])) {
        const sceneHaystack = normalizeSearch([
          sc.number, sc.numberUk, sc.title, sc.titleUk, sc.setting, sc.settingOriginal, act.actTitle, act.actTitleOriginal
        ].join(' '));
        if (sceneHaystack.includes(q)) {
          results.push({
            kind: 'scene',
            operaId: op.id,
            sceneId: sc.id,
            lineId: '',
            label: `${localPrefix}${chamber ? typeLabel : getActTitle(act)}`,
            title: getSceneTitleDisplay(sc),
            meta: getSceneNumber(sc),
            snippet: makeSearchSnippet(`${getSceneNumber(sc)} · ${getSceneTitleDisplay(sc)}`, q)
          });
        }
      }

      const loaded = loadedActsCache.get(act.file);
      if (!loaded) continue;
      for (const sc of (loaded.scenes || [])) {
        for (const line of (sc.lines || [])) {
          const words = line.words || [];
          const lineHaystack = normalizeSearch([
            line.sourceText, line.meaning, line.stageDirection, line.stageDirectionUk, line.tempo,
            line.section, line.sectionOriginal, line.form, line.formOriginal,
            ...words.flatMap(w => [w.text, w.literal, w.base, w.ipa, w.note, w.fact])
          ].join(' '));
          if (!lineHaystack.includes(q)) continue;

          let snippetSource = line.sourceText || line.meaning || '';
          if (!normalizeSearch(snippetSource).includes(q)) {
            const matchingWord = words.find(w => normalizeSearch([w.text, w.literal, w.base, w.ipa, w.note, w.fact].join(' ')).includes(q));
            if (matchingWord) {
              snippetSource = [matchingWord.text, matchingWord.ipa, matchingWord.literal].filter(Boolean).join(' — ');
            } else {
              const candidates = [line.meaning, line.section, line.stageDirection, line.stageDirectionUk, line.tempo].filter(Boolean);
              snippetSource = candidates.find(value => normalizeSearch(value).includes(q)) || candidates[0] || snippetSource;
            }
          }

          results.push({
            kind: 'line',
            operaId: op.id,
            sceneId: sc.id,
            lineId: line.id,
            label: `${localPrefix}${chamber
              ? `${typeLabel} · ${getSceneNumber(sc)} · рядок ${line.num}`
              : `${getActTitle(act)} · ${getSceneNumber(sc)} · рядок ${line.num}`}`,
            title: getSceneTitleDisplay(sc),
            meta: getLineSection(line),
            snippet: makeSearchSnippet(snippetSource, q)
          });
        }
      }
    }
  }

  return results.slice(0, 60);
}

export function applyPendingHighlight() {
  const lineId = state.pendingHighlightLineId;
  if (!lineId) return;
  state.pendingHighlightLineId = null;
  requestAnimationFrame(() => {
    const el = document.getElementById(`line-${lineId}`);
    if (!el) return;
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    el.classList.add('line-highlight');
    setTimeout(() => el.classList.remove('line-highlight'), 2800);
  });
}

export async function openSearchResult(operaId, sceneId, lineId) {
  if (!sceneId) return;
  const work = getWorkById(operaId);
  if (!work) return;
  const chamber = isChamberWork(work);
  // Локальний модуль, знайдений у звичайному каталозі, повертає туди ж,
  // а не до полиці «Мої модулі».
  const fromLocal = state.catalogSection === 'local' || state.returnToLocal;
  state.catalogSection = chamber ? 'chamber' : 'opera';
  if (chamber) {
    state.selectedChamberId = work.id;
    // Пошук може вести до номера поза вибраними: показуємо повний список.
    state.chamberView = 'numbers';
  } else {
    state.selectedOperaId = work.id;
  }
  state.selectedRoleId = 'all';
  state.readMode = 'all';
  state.returnToLocal = fromLocal;
  state.pendingHighlightLineId = lineId || null;
  state.screen = isDesktopViewport() ? 'scenes' : 'reader';
  await openScene(operaId, sceneId, { fromLocal });
}

/**
 * =========================================================================
 * 3.2. ОЗВУЧЕННЯ: СЛОВА ТА ЦІЛІ АРІЇ
 * =========================================================================
 */
export function getSceneArias(scene) {
  const opera = getSelectedOpera();
  if (!opera) return [];
  // У камерному вокалі озвучуємо лише явно задані арії, без оперних підказок.
  if (isChamberWork(opera) && !(Array.isArray(opera.arias) && opera.arias.length)) return [];
  const lines = scene.lines || [];
  const cues = Array.isArray(opera.arias) && opera.arias.length ? opera.arias : ARIA_CUES;
  return cues
    .filter(cue => !cue.operaId || cue.operaId === opera.id)
    .map(cue => {
      const startIdx = lines.findIndex(line => normalizeSearch(line.sourceText).includes(normalizeSearch(cue.startText)));
      if (startIdx < 0) return null;
      let endIdx = startIdx;
      for (let i = startIdx; i < lines.length; i += 1) {
        const roles = lines[i].roles || [];
        if (roles.includes(cue.role) || roles.length === 0) endIdx = i;
        if (normalizeSearch(lines[i].sourceText).includes(normalizeSearch(cue.endText))) {
          endIdx = i;
          break;
        }
      }
      const ariaLines = lines
        .slice(startIdx, endIdx + 1)
        .filter(line => (line.roles || []).includes(cue.role));
      if (ariaLines.length === 0) return null;
      return {
        ...cue,
        lineIds: ariaLines.map(line => line.id),
        text: ariaLines.map(line => line.sourceText).join(' ')
      };
    })
    .filter(Boolean);
}

export function getSpeechLang() {
  const opera = getSelectedOpera();
  return opera.speechLang || (opera.languageOriginal === 'Français' ? 'fr-FR' : 'it-IT');
}

export function getAudioLang() {
  const opera = getSelectedOpera();
  return String(opera.audioLang || getSpeechLang().split('-')[0] || '').toLowerCase();
}

export const AUDIO_APOSTROPHES = /[’‘ʼ`´]/g;

// Той самий ключ, що й в authoring/tools/generate_audio.py: діакритика зберігається,
// апострофи уніфікуються, регістр і зайві пробіли ігноруються.
export function audioKey(value) {
  return String(value || '')
    .normalize('NFC')
    .replace(AUDIO_APOSTROPHES, "'")
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export function getCachedAudioManifest() {
  return audioManifestCache.manifest || null;
}

export async function loadAudioManifest() {
  const cache = audioManifestCache;
  if (cache.manifest) return cache.manifest;
  if (cache.promise) return cache.promise;
  // Після помилки не довбаємо сервер на кожен клік, але й не кешуємо назавжди.
  if (cache.failedAt && Date.now() - cache.failedAt < 5000) return null;
  cache.promise = (async () => {
    try {
      const res = await fetch(AUDIO_MANIFEST_URL, { cache: 'no-cache' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const manifest = await res.json();
      manifest.__baseUrl = new URL('./', new URL(AUDIO_MANIFEST_URL, window.location.href)).href;
      cache.manifest = manifest;
      cache.failedAt = 0;
      return manifest;
    } catch (e) {
      cache.failedAt = Date.now();
      return null;
    } finally {
      cache.promise = null;
    }
  })();
  return cache.promise;
}

export function audioEntryUrl(manifest, entry) {
  if (!manifest || !entry || entry.status !== 'ready' || !entry.file) return null;
  return new URL(entry.file, manifest.__baseUrl).href;
}

export function resolveWordAudio(manifest, text) {
  if (!manifest) return null;
  const section = manifest.languages && manifest.languages[getAudioLang()];
  const entry = section && section.words ? section.words[audioKey(text)] : null;
  return audioEntryUrl(manifest, entry);
}

export function resolveAriaAudio(manifest, ariaId) {
  if (!manifest || !ariaId) return null;
  const operaArias = manifest.arias && manifest.arias[getSelectedOpera().id];
  return audioEntryUrl(manifest, operaArias ? operaArias[ariaId] : null);
}

export let activeUtterance = null;
export let activeSpeechButton = null;
export let speechRequestSeq = 0;

export function setSpeechButtonState(btn, mode) {
  if (!btn) return;
  if (!btn.dataset.speechOriginal) {
    btn.dataset.speechOriginal = btn.innerHTML;
    btn.dataset.speechIdleLabel = btn.getAttribute('aria-label') || '';
  }
  btn.dataset.speechState = mode;
  if (mode === 'idle') {
    btn.innerHTML = btn.dataset.speechOriginal;
    btn.classList.remove('is-playing');
    btn.disabled = false;
    btn.setAttribute('aria-pressed', 'false');
    if (btn.dataset.speechIdleLabel) btn.setAttribute('aria-label', btn.dataset.speechIdleLabel);
    return;
  }
  if (mode === 'loading') {
    btn.disabled = true;
    btn.classList.remove('is-playing');
    btn.setAttribute('aria-pressed', 'false');
    btn.innerHTML = '<span aria-hidden="true">⏳</span><span>Готую…</span>';
    return;
  }
  // «playing» лишається клікабельним: повторний клік зупиняє звук.
  btn.disabled = false;
  btn.classList.add('is-playing');
  btn.setAttribute('aria-pressed', 'true');
  btn.setAttribute('aria-label', 'Зупинити вимову');
  btn.innerHTML = '<span aria-hidden="true">⏹</span><span>Зупинити</span>';
}

export function stopPronunciation() {
  speechRequestSeq += 1;
  if ('speechSynthesis' in window) {
    try { window.speechSynthesis.cancel(); } catch (e) {}
  }
  activeUtterance = null;
  if (activeAudio) {
    try {
      activeAudio.pause();
      activeAudio.currentTime = 0;
    } catch (e) {}
    setActiveAudio(null);
  }
  const btn = activeSpeechButton;
  activeSpeechButton = null;
  if (btn) setSpeechButtonState(btn, 'idle');
  document.querySelectorAll('[data-speech-state="playing"], [data-speech-state="loading"]').forEach(other => {
    if (other !== btn) setSpeechButtonState(other, 'idle');
  });
}

// Safari часто віддає порожній список голосів до події voiceschanged.
export let cachedVoices = [];
export function refreshSpeechVoices() {
  if (!('speechSynthesis' in window)) return;
  try { cachedVoices = window.speechSynthesis.getVoices() || []; } catch (e) { cachedVoices = []; }
}
if ('speechSynthesis' in window) {
  refreshSpeechVoices();
  try { window.speechSynthesis.addEventListener('voiceschanged', refreshSpeechVoices); } catch (e) {}
}

export function findSpeechVoice(lang) {
  if (!cachedVoices.length) refreshSpeechVoices();
  const target = String(lang || '').replace('_', '-').toLowerCase();
  const primary = target.split('-')[0];
  return cachedVoices.find(v => (v.lang || '').replace('_', '-').toLowerCase() === target)
    || cachedVoices.find(v => (v.lang || '').toLowerCase().startsWith(primary))
    || null;
}

export function resetSpeechButton(btn) {
  if (activeSpeechButton === btn) activeSpeechButton = null;
  setSpeechButtonState(btn, 'idle');
}

export function speakWithWebSpeech(text, btn, lang) {
  if (!('speechSynthesis' in window)) {
    showToast('Браузер не підтримує озвучення.');
    resetSpeechButton(btn);
    return;
  }
  const voice = findSpeechVoice(lang);
  if (!voice) {
    const code = String(lang || '').toLowerCase();
    const message = code.startsWith('fr')
      ? 'У браузері немає французького голосу для озвучення.'
      : code.startsWith('de')
        ? 'У браузері немає німецького голосу для озвучення.'
        : 'У браузері немає італійського голосу для озвучення.';
    showToast(message);
    resetSpeechButton(btn);
    return;
  }

  const utterance = new SpeechSynthesisUtterance(text);
  utterance.lang = lang;
  utterance.voice = voice;
  utterance.rate = 0.85;
  utterance.pitch = 1;

  activeUtterance = utterance;
  activeSpeechButton = btn || null;
  setSpeechButtonState(btn, 'playing');

  utterance.onend = () => {
    if (activeUtterance === utterance) activeUtterance = null;
    resetSpeechButton(btn);
  };
  utterance.onerror = (event) => {
    if (activeUtterance === utterance) activeUtterance = null;
    resetSpeechButton(btn);
    const reason = event && event.error;
    if (reason !== 'canceled' && reason !== 'interrupted') {
      showToast('Не вдалося озвучити текст.');
    }
  };

  try {
    window.speechSynthesis.cancel();
    window.speechSynthesis.speak(utterance);
  } catch (e) {
    activeUtterance = null;
    resetSpeechButton(btn);
    showToast('Не вдалося озвучити текст.');
  }
}

export async function playPronunciation(text, btn, options = {}) {
  const cleanText = String(text || '').replace(/\s+/g, ' ').trim();
  if (!cleanText) return;

  // Повторний клік по активній кнопці не запускає звук заново, а зупиняє його.
  if (btn && btn.dataset.speechState === 'playing' && activeSpeechButton === btn) {
    stopPronunciation();
    return;
  }
  stopPronunciation();
  const requestId = ++speechRequestSeq;

  const lang = getSpeechLang();
  let manifest = getCachedAudioManifest();
  if (!manifest) {
    setSpeechButtonState(btn, 'loading');
    manifest = await loadAudioManifest();
    if (requestId !== speechRequestSeq) return;
  }

  const audioUrl = manifest
    ? (options.ariaId ? resolveAriaAudio(manifest, options.ariaId) : resolveWordAudio(manifest, cleanText))
    : null;

  if (!audioUrl) {
    speakWithWebSpeech(cleanText, btn, lang);
    return;
  }

  setSpeechButtonState(btn, 'loading');
  const audio = new Audio(audioUrl);
  setActiveAudio(audio);
  activeSpeechButton = btn || null;
  let failed = false;

  const fail = () => {
    if (failed) return;
    failed = true;
    // Якщо користувач уже запустив інший звук, не перебиваємо його мовним синтезом.
    if (activeAudio !== audio) return;
    setActiveAudio(null);
    resetSpeechButton(btn);
    speakWithWebSpeech(cleanText, btn, lang);
  };

  audio.onended = () => {
    if (activeAudio === audio) {
      setActiveAudio(null);
      resetSpeechButton(btn);
    }
  };
  audio.onerror = fail;

  try {
    await audio.play();
    if (activeAudio === audio) setSpeechButtonState(btn, 'playing');
  } catch (e) {
    fail();
  }
}

export async function playAria(aria, btn) {
  if (!aria) return;
  await playPronunciation(aria.text, btn, { ariaId: aria.id });
}

// Після зміни підписів Home перемальовується; щоб поповер налаштувань
// не програвав анімацію появи вдруге, на час цього рендера вимикаємо її.
let suppressNextHomeSettingsAnim = false;

export function shouldSuppressHomeSettingsAnim() {
  return suppressNextHomeSettingsAnim;
}

export function renderThemeSwitcher() {
  return `
    <div class="inline-flex items-center p-1 rounded-full bg-elevated border border-borderline" role="group">
      ${THEMES.map(t => `
        <button type="button" data-set-theme="${t.id}" aria-pressed="${state.theme === t.id}" class="min-h-[44px] px-4 rounded-full text-xs font-semibold transition whitespace-nowrap ${
          state.theme === t.id ? 'bg-card text-ink shadow-xs' : 'text-muted hover:text-ink'
        }">${t.label}</button>
      `).join('')}
    </div>
  `;
}

export function bindThemeButtons() {
  document.querySelectorAll('[data-set-theme]').forEach(btn => {
    btn.addEventListener('click', () => {
      if (state.theme === btn.dataset.setTheme) return;
      state.theme = btn.dataset.setTheme;
      beginThemeTransition();
      applyTheme(state.theme);
      persistUI();
      syncThemeButtons();
      // Панель налаштувань не перемальовується, але повертаємо фокус на
      // вибраний перемикач, щоб він не губився після перемикання теми.
      document.querySelector(`[data-set-theme="${state.theme}"]`)?.focus({ preventScroll: true });
    });
  });
  document.querySelectorAll('[data-set-label-mode]').forEach(btn => {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.setLabelMode === 'original' ? 'original' : 'uk';
      if (state.labelMode === mode) return;
      state.labelMode = mode;
      persistUI();
      suppressNextHomeSettingsAnim = true;
      render();
      suppressNextHomeSettingsAnim = false;
      // Повертаємо фокус на вибраний перемикач, бо render() замінив DOM.
      document.querySelector(`[data-set-label-mode="${mode}"]`)?.focus({ preventScroll: true });
    });
  });
}

export function renderLabelModeSwitcher() {
  return `
    <div class="inline-flex items-center p-1 rounded-xl bg-elevated border border-borderline" role="group" title="Перемикає лише метадані: назви, ролі, номери. Текст лібрето не змінюється.">
      <button type="button" data-set-label-mode="original" aria-pressed="${state.labelMode === 'original'}" class="min-h-[44px] px-4 rounded-full text-xs font-semibold transition whitespace-nowrap ${
        state.labelMode === 'original' ? 'bg-card text-ink shadow-xs' : 'text-muted hover:text-ink'
      }">Оригінал</button>
      <button type="button" data-set-label-mode="uk" aria-pressed="${state.labelMode === 'uk'}" class="min-h-[44px] px-4 rounded-full text-xs font-semibold transition whitespace-nowrap ${
        state.labelMode === 'uk' ? 'bg-card text-ink shadow-xs' : 'text-muted hover:text-ink'
      }">Переклад</button>
    </div>
  `;
}

export async function openOpera(operaId, options = {}) {
  const opera = (DB.operas || []).find(op => op.id === operaId && !isChamberWork(op));
  if (!opera) return;

  stopPronunciation();
  loadAudioManifest();
  const allScenes = (opera.acts || []).flatMap(act => act.scenes || []);
  const currentSceneBelongs = allScenes.some(scene => scene.id === state.selectedSceneId);

  state.catalogSection = 'opera';
  state.selectedOperaId = opera.id;
  state.screen = 'scenes';
  state.activeWordFlatIndex = null;
  state.returnToArias = false;
  state.returnToLocal = !!(options && options.fromLocal);
  if (!currentSceneBelongs) {
    state.selectedSceneId = allScenes[0] ? allScenes[0].id : '';
  }
  // Відкриття твору зі списку сцен теж вважається останнім: інакше на
  // планшеті/десктопі, де читалка показує вибрану сцену одразу, твір не
  // потрапляв до «Останні» й не піднімався в каталозі.
  if (state.selectedSceneId) recordRecent(opera.id, state.selectedSceneId);

  state.currentLoadedAct = null;
  const selectedPromise = state.selectedSceneId ? ensureActLoaded(opera, state.selectedSceneId) : null;
  const allPromise = state.sceneSort === 'number' ? loadAllOperaActs(opera) : null;
  const selectedInfo = state.selectedSceneId ? getSelectedActLoadInfo(opera) : null;
  const anyActLoading = (opera.acts || []).some(act => getActLoadInfo(opera, act).status === 'loading');
  if ((selectedPromise && selectedInfo && selectedInfo.status === 'loading') || (allPromise && anyActLoading)) {
    render();
  }

  state.currentLoadedAct = selectedPromise ? await selectedPromise : null;
  if (allPromise) await allPromise;

  persistUI();
  render();
  if (state.restoreScenesScrollY) {
    const y = state.scenesScrollY || 0;
    state.restoreScenesScrollY = false;
    requestAnimationFrame(() => window.scrollTo(0, y));
  }
}

export function openChamberCatalog(options = {}) {
  chamberRowQuickAdd = false;
  stopPronunciation();
  state.catalogSection = 'chamber';
  state.screen = 'catalog';
  state.searchQuery = '';
  state.activeWordFlatIndex = null;
  state.currentLoadedAct = null;
  state.returnToArias = false;
  state.returnToLocal = false;
  persistUI();
  render();
}

export function openOperaCatalog(options = {}) {
  stopPronunciation();
  state.catalogSection = 'opera';
  state.screen = 'catalog';
  state.searchQuery = '';
  state.activeWordFlatIndex = null;
  state.currentLoadedAct = null;
  state.returnToArias = false;
  state.returnToLocal = false;
  persistUI();
  render();
}

let ariasLoading = false;

async function loadOperaActsForArias(forceErrors = false) {
  const requests = [];
  for (const opera of getOperas()) {
    for (const act of (opera.acts || [])) {
      requests.push(ensureActLoaded(opera, ((act.scenes || [])[0] || {}).id || '', { force: forceErrors }));
    }
  }
  await Promise.all(requests);
}

function getAriaLoadFailures() {
  const failures = [];
  for (const opera of getOperas()) {
    for (const act of (opera.acts || [])) {
      if (loadedActsCache.has(act.file)) continue;
      const entry = actLoadStates.get(act.file);
      if (entry && entry.status === 'error') {
        failures.push({ opera, act, file: act.file, error: entry.error || '' });
      }
    }
  }
  return failures;
}

async function retryAriasCatalog() {
  ariasLoading = true;
  render();
  try {
    await loadOperaActsForArias(true);
  } finally {
    ariasLoading = false;
  }
  render();
}

/** Арії збираються з тих самих ознак, що й фільтр «Тільки арії». */
export function collectAriaEntries() {
  const entries = [];
  for (const opera of getOperas()) {
    for (const act of (opera.acts || [])) {
      const actData = loadedActsCache.get(act.file);
      if (!actData) continue;
      const sceneMeta = new Map((act.scenes || []).map(scene => [scene.id, scene]));
      for (const scene of (actData.scenes || [])) {
        const groups = new Map();
        (scene.lines || []).forEach(line => {
          if (getLinePieceKind(line) !== 'aria') return;
          const key = `${scene.id}|${getLinePieceBlockKey(line)}`;
          if (!groups.has(key)) groups.set(key, []);
          groups.get(key).push(line);
        });
        groups.forEach((lines, key) => {
          const first = lines[0] || {};
          const meta = sceneMeta.get(scene.id) || {};
          const roles = Array.from(new Set(lines.flatMap(line => line.roles || [])))
            .map(roleId => getRoleName(getRoleMeta(opera, roleId)))
            .filter(Boolean);
          const number = String(first.piece || first.pieceId || first.section || '').match(/N°\s*\d+/i)?.[0] || '';
          const formOriginal = first.pieceTitle || first.formOriginal || first.form || '';
          const incipit = String(first.sourceText || '')
            .replace(/^\s*[<(][^)>]*[>)]\s*/, '')
            .replace(/[.,;:!?…]+/g, ' ')
            .trim()
            .split(/\s+/)
            .slice(0, 4)
            .join(' ');
          const label = [number, formOriginal].filter(Boolean).join(' ');
          entries.push({
            id: key,
            operaId: opera.id,
            sceneId: scene.id,
            firstLineId: first.id || '',
            pieceId: first.pieceId || first.piece || '',
            operaTitle: getOperaTitle(opera),
            composer: getOperaComposer(opera),
            actTitle: act.actTitle || `Дія ${act.actIndex}`,
            sceneTitle: pickLabel(meta, 'titleUk', 'title'),
            title: `${label}${incipit ? ` — ${incipit}` : ''}` || 'Арія',
            incipit,
            number,
            formOriginal,
            badge: pickLabel(first, 'section', 'sectionOriginal') || pickLabel(first, 'form', 'formOriginal') || 'Арія',
            roles
          });
        });
      }
    }
  }
  return entries;
}

export async function openAriasCatalog() {
  stopPronunciation();
  state.catalogSection = 'arias';
  state.screen = 'catalog';
  state.searchQuery = '';
  state.activeWordFlatIndex = null;
  state.currentLoadedAct = null;
  state.returnToArias = false;
  state.returnToLocal = false;
  persistUI();

  const needLoad = getOperas().some(opera => (opera.acts || []).some(act => !loadedActsCache.has(act.file)));
  if (needLoad) {
    ariasLoading = true;
    render();
    try {
      await loadOperaActsForArias(true);
    } catch (e) {
      // Часткові/повні помилки завантаження покажемо попередженням у списку.
    } finally {
      ariasLoading = false;
    }
  }
  render();
}

export async function openOperaAria(index) {
  const entry = collectAriaEntries()[Number(index)];
  if (!entry) return;
  state.operaPieceFilter = 'aria';
  state.pendingHighlightLineId = entry.firstLineId;
  state.screen = isDesktopViewport() ? 'scenes' : 'reader';
  await openScene(entry.operaId, entry.sceneId, { fromArias: true });
}

export async function openChamberWork(workId, options = {}) {
  const work = getWorkById(workId);
  if (!work || !isChamberWork(work)) return;
  chamberRowQuickAdd = false;

  stopPronunciation();
  loadAudioManifest();
  state.catalogSection = 'chamber';
  state.selectedChamberId = work.id;
  state.chamberView = state.chamberView === 'selection' ? 'selection' : 'numbers';
  state.screen = 'scenes';
  state.activeWordFlatIndex = null;
  state.returnToArias = false;
  state.returnToLocal = !!(options && options.fromLocal);

  const selection = getChamberSelectionIds(work.id);
  if (!selection.size) state.chamberView = 'numbers';
  const effectiveView = getEffectiveChamberView();
  const pool = effectiveView === 'selection' ? getChamberSelectionNumbers(work) : getChamberNumbers(work);
  const allScenes = getWorkSceneIds(work);
  let sceneId = state.selectedChamberSceneId;
  if (!allScenes.includes(sceneId) || (effectiveView === 'selection' && !selection.has(sceneId))) {
    sceneId = pool[0] ? pool[0].id : (allScenes[0] || '');
  }
  state.selectedChamberSceneId = sceneId;
  if (sceneId) recordRecent(work.id, sceneId);
  state.currentLoadedAct = null;
  const loadPromise = sceneId ? ensureActLoaded(work, sceneId) : null;
  const actInfo = sceneId ? getSelectedActLoadInfo(work) : null;
  if (loadPromise && actInfo && actInfo.status === 'loading') render();
  state.currentLoadedAct = loadPromise ? await loadPromise : null;

  persistUI();
  render();
  if (state.restoreScenesScrollY) {
    const y = state.scenesScrollY || 0;
    state.restoreScenesScrollY = false;
    requestAnimationFrame(() => window.scrollTo(0, y));
  }
}

export async function openScene(operaId, sceneId, options = {}) {
  stopPronunciation();
  loadAudioManifest();
  state.pendingPieceScroll = options.pieceTarget || null;
  state.pieceView = options.pieceView || null;
  const work = getWorkById(operaId);
  if (!work) return;
  if (isChamberWork(work)) {
    state.catalogSection = 'chamber';
    state.selectedChamberId = work.id;
    state.selectedChamberSceneId = sceneId;
  } else {
    state.catalogSection = 'opera';
    state.selectedOperaId = work.id;
    state.selectedSceneId = sceneId;
  }
  state.activeWordFlatIndex = null;
  state.returnToArias = !!(options && options.fromArias);
  if (options && Object.prototype.hasOwnProperty.call(options, 'fromLocal')) {
    state.returnToLocal = !!options.fromLocal;
  }
  expandedHiddenBlocks.clear();

  const opera = getSelectedOpera();
  state.currentLoadedAct = null;
  const loadPromise = sceneId ? ensureActLoaded(opera, sceneId) : null;
  const actInfo = sceneId ? getSelectedActLoadInfo(opera) : null;
  if (loadPromise && actInfo && actInfo.status === 'loading') {
    persistUI();
    render();
  }
  state.currentLoadedAct = loadPromise ? await loadPromise : null;

  if (sceneId && !state.progress[sceneId]) {
    state.progress[sceneId] = 'in_progress';
    saveJSON(STORAGE_KEY, state.progress);
  }
  recordRecent(work.id, sceneId);
  persistUI();
  render();
}

export function chamberNavigationIndex(work) {
  const list = getChamberNavigation(work);
  const currentId = getActiveSceneId();
  const index = list.findIndex(scene => scene.id === currentId);
  return { list, index };
}

export async function goChamberScene(workId, sceneId) {
  if (!sceneId) return;
  await openScene(workId, sceneId);
}

function announceChamberReaderPosition() {
  const status = document.getElementById('chamber-reader-status');
  const activeScene = getSelectedScene();
  if (!status || !activeScene) return;
  const mode = getEffectiveChamberView() === 'selection' ? ', Вибрані номери' : '';
  status.textContent = `${getSceneNumber(activeScene)} ${getSceneTitleDisplay(activeScene)}${mode}`;
}

export async function moveChamberScene(work, direction) {
  const { list, index } = chamberNavigationIndex(work);
  if (!list.length) return;
  const start = index < 0 ? (direction > 0 ? -1 : list.length) : index;
  const next = list[start + direction];
  if (!next) return;
  await goChamberScene(work.id, next.id);
  const heading = document.getElementById('chamber-scene-title');
  if (heading) heading.focus({ preventScroll: true });
  announceChamberReaderPosition();
}

export function toggleChamberSelection(workId, sceneId) {
  const selection = getChamberSelectionIds(workId);
  const adding = !selection.has(sceneId);
  if (adding) selection.add(sceneId);
  else selection.delete(sceneId);
  if (!adding && selection.size === 0) chamberRowQuickAdd = false;
  setChamberBucket('selections', workId, Array.from(selection));

  if (!adding && isChamberSelectionMode() && getActiveSceneId() === sceneId) {
    const work = getWorkById(workId);
    const remaining = work ? getChamberSelectionNumbers(work) : [];
    if (remaining[0]) {
      showToast('Прибрано з вибраних номерів.');
      goChamberScene(workId, remaining[0].id);
      return;
    }
    state.chamberView = 'numbers';
    persistUI();
    showToast('Прибрано з вибраних номерів.');
    render();
    return;
  }

  showToast(adding ? 'Додано до вибраних номерів.' : 'Прибрано з вибраних номерів.');
  render();
}

export function resetChamberSelection(workId) {
  const affectsCurrentView = state.catalogSection === 'chamber'
    && state.selectedChamberId === workId
    && state.chamberView === 'selection';
  chamberRowQuickAdd = false;
  setChamberBucket('selections', workId, []);
  if (affectsCurrentView) state.chamberView = 'numbers';
  persistUI();
  render();
}

export function resetChamberSelectionWithUndo(workId) {
  const work = getWorkById(workId);
  if (!work) return;
  const previousIds = Array.from(getChamberSelectionIds(workId));
  if (!previousIds.length) return;
  const wasCurrent = state.catalogSection === 'chamber' && state.selectedChamberId === workId;
  const previousView = state.chamberView;
  resetChamberSelection(workId);
  showToast('Вибрані номери очищено.', {
    duration: 6000,
    action: {
      label: 'Скасувати',
      onClick: () => {
        setChamberBucket('selections', workId, previousIds);
        if (wasCurrent) state.chamberView = previousView;
        persistUI();
        render();
      }
    }
  });
}

export function fillChamberSelection(workId) {
  const work = getWorkById(workId);
  if (!work) return;
  const ids = getChamberNumbers(work).map(s => s.id);
  setChamberBucket('selections', workId, ids);
  showToast('Усі номери додано до вибраних.');
  render();
}

export async function setChamberView(view, options = {}) {
  const work = getSelectedOpera();
  if (!work) return;
  const nextView = view === 'selection' && getChamberSelectionIds(work.id).size > 0 ? 'selection' : 'numbers';
  state.chamberView = nextView;
  const list = getChamberNavigation(work);
  if (!list.some(scene => scene.id === getActiveSceneId())) {
    const next = list[0] || null;
    state.selectedChamberSceneId = next ? next.id : '';
    state.currentLoadedAct = null;
    const loadPromise = next ? ensureActLoaded(work, next.id) : null;
    const actInfo = next ? getSelectedActLoadInfo(work) : null;
    if (loadPromise && actInfo && actInfo.status === 'loading') {
      persistUI();
      render();
    }
    state.currentLoadedAct = loadPromise ? await loadPromise : null;
    if (next && !state.progress[next.id]) {
      state.progress[next.id] = 'in_progress';
      saveJSON(STORAGE_KEY, state.progress);
    }
  }
  persistUI();
  render();
  announceChamberReaderPosition();
}

let chamberScopeBusy = false;

async function toggleChamberScope() {
  if (chamberScopeBusy) return;
  const work = getSelectedOpera();
  if (!work || state.catalogSection !== 'chamber') return;
  if (getChamberSelectionIds(work.id).size === 0) {
    showToast('Немає вибраних номерів.');
    return;
  }
  chamberScopeBusy = true;
  try {
    const nextView = getEffectiveChamberView() === 'selection' ? 'numbers' : 'selection';
    await setChamberView(nextView);
    const heading = document.getElementById('chamber-scene-title');
    if (heading) heading.focus({ preventScroll: true });
  } finally {
    chamberScopeBusy = false;
  }
}



/**
 * =========================================================================
 * 4. ТОЧКОВЕ ВИДІЛЕННЯ СЛОВА ТА ІНСПЕКТОР
 * =========================================================================
 */
export function selectWordOptimized(flatIdx, options = {}) {
  const scene = getSelectedScene();
  const flatWords = getFlattenedSceneWords(scene);
  if (flatIdx < 0 || flatIdx >= flatWords.length) return;

  const desktopCardWasOpen = isDesktopViewport()
    && !(document.getElementById('desktop-word-inspector-root')?.classList.contains('hidden') ?? false);

  stopPronunciation();
  // Підвантажуємо маніфест заздалегідь, щоб клік «Вимова» не втрачав жест користувача.
  loadAudioManifest();

  const mobileSheetOpen = isMobileWordSheetOpen();

  if (state.activeWordFlatIndex !== null) {
    const prevEl = document.querySelector(`.word-chip[data-flat-idx="${state.activeWordFlatIndex}"]`);
    if (prevEl) prevEl.classList.remove('is-selected');
  }

  state.activeWordFlatIndex = flatIdx;
  const nextEl = document.querySelector(`.word-chip[data-flat-idx="${flatIdx}"]`);
  if (nextEl) {
    nextEl.classList.add('is-selected');
    // На mobile не скролимо основну стрічку: scrollIntoView + fixed-body lock дає "напіввідкриту" картку.
    // На desktop скролимо тільки коли інспектор ще не відкритий.
    if (isDesktopViewport() && !mobileSheetOpen) {
      nextEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }

  if (isDesktopViewport()) {
    const inspector = document.getElementById('desktop-word-inspector');
    if (inspector) {
      inspector.innerHTML = renderDesktopWordInspector(scene);
      bindDesktopInspectorEvents();
    }
    const root = document.getElementById('desktop-word-inspector-root');
    if (root) {
      root.classList.remove('hidden');
      root.setAttribute('aria-hidden', 'false');
      const workspace = root.closest('.desktop-workspace');
      if (workspace) workspace.dataset.inspector = 'open';
      // Анімація появи — лише коли картка відкривається, а не при переході між словами.
      const card = document.getElementById('desktop-word-inspector');
      const reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      if (card && !desktopCardWasOpen && !reduceMotion) {
        card.classList.remove('word-inspector-enter');
        void card.offsetWidth;
        card.classList.add('word-inspector-enter');
        card.addEventListener('animationend', () => card.classList.remove('word-inspector-enter'), { once: true });
      }
    }
  } else {
    openMobileWordSheet(flatIdx);
  }

  // Картка слова — накладка: браузерний «назад» або Esc спершу закриває її.
  // Перемикання слова стрілками / наступним кліком оновлює той самий запис.
  pushOverlay(
    'word-card',
    () => clearSelectedWordOptimized({ fromNav: true }),
    () => state.activeWordFlatIndex === flatIdx && (isDesktopViewport()
      ? !!(document.getElementById('desktop-word-inspector-root') && !document.getElementById('desktop-word-inspector-root').classList.contains('hidden'))
      : isMobileWordSheetOpen())
  );
}

/**
 * Клік відкриває картку слова, але не заважає виділяти текст для копіювання.
 * Після протягування мишею виділення не згортається — картку не відкриваємо.
 */
export function bindWordChipEvents() {
  document.querySelectorAll('.word-chip').forEach(chip => {
    chip.addEventListener('click', () => {
      const selection = window.getSelection();
      if (selection && !selection.isCollapsed && selection.toString().trim()) return;
      if (chip.dataset.flatIdx === undefined) return;
      const flatIdx = Number(chip.dataset.flatIdx);
      // Повторний клік по вже вибраному слову закриває картку.
      if (state.activeWordFlatIndex === flatIdx) {
        clearSelectedWordOptimized();
        return;
      }
      selectWordOptimized(flatIdx);
    });
  });
}

export function clearSelectedWordOptimized(options = {}) {
  // Закриття з інтерфейсу — це крок «назад» у історії (закриває накладку).
  // Відновлення зі знімка (fromNav) лише прибирає DOM без нового кроку.
  if (!(options && options.fromNav) && state.activeWordFlatIndex !== null && requestBack()) {
    return;
  }
  stopPronunciation();
  if (state.activeWordFlatIndex !== null) {
    const prevEl = document.querySelector(`.word-chip[data-flat-idx="${state.activeWordFlatIndex}"]`);
    if (prevEl) prevEl.classList.remove('is-selected');
  }
  state.activeWordFlatIndex = null;

  if (isDesktopViewport()) {
    const inspector = document.getElementById('desktop-word-inspector');
    if (inspector) inspector.innerHTML = renderDesktopWordInspector(getSelectedScene());
    const root = document.getElementById('desktop-word-inspector-root');
    if (root) {
      root.classList.add('hidden');
      root.setAttribute('aria-hidden', 'true');
      const workspace = root.closest('.desktop-workspace');
      if (workspace) workspace.dataset.inspector = 'closed';
    }
  } else {
    closeMobileWordSheetAnimated();
  }
}

/**
 * =========================================================================
 * 5. РЕНДЕР ІНТЕРФЕЙСУ (ДЕСКТОП І МОБІЛЬНИЙ)
 * =========================================================================
 */
export function capturePreservedScrolls() {
  const map = { __windowY: window.scrollY || 0 };
  document.querySelectorAll('[data-preserve-scroll]').forEach(el => {
    const key = el.getAttribute('data-preserve-scroll');
    if (key) map[key] = el.scrollTop;
  });
  return map;
}
export function restorePreservedScrolls(map) {
  if (!map) return;
  document.querySelectorAll('[data-preserve-scroll]').forEach(el => {
    const key = el.getAttribute('data-preserve-scroll');
    if (key && Object.prototype.hasOwnProperty.call(map, key)) {
      el.scrollTop = map[key];
    }
  });
  // Preserve window scroll for chamber desktop interactions to avoid jump-to-top on rerender.
  // Skip when an explicit scroll-to-top/reader was requested.
  if (isDesktopViewport() && state.catalogSection === 'chamber' && !state.pendingScrollToTop) {
    window.scrollTo(0, map.__windowY || 0);
  }
}

const BASE_VIEWPORT = 'width=device-width, initial-scale=1.0';
const READER_VIEWPORT = 'width=device-width, initial-scale=1.0, maximum-scale=5.0, user-scalable=yes';

/** Режим читання — лише телефон і лише екран читалки (опери й камерний вокал). */
export function isReaderModeActive() {
  return Boolean(state.readerMode) && state.screen === 'reader' && !isDesktopViewport();
}

/**
 * Робоча колонка на десктопі: список дій/сцен ліворуч від читалки.
 * Ховається кнопкою в шапці читалки; стан запам'ятовується між сеансами.
 */
export function isScenesPanelOpen() {
  return state.panels.scenes;
}

/**
 * Синхронізує розмітку робочої колонки зі станом без повного render():
 * сітка, inert/aria-hidden і підписи обох перемикачів (у шапці та смузі).
 */
function syncWorkspacePanelDom() {
  const open = state.panels.scenes;
  const workspace = document.querySelector('.desktop-workspace');
  if (workspace) workspace.dataset.panelScenes = open ? 'open' : 'closed';
  const sidebar = document.getElementById('desktop-scenes-sidebar');
  if (sidebar) {
    sidebar.toggleAttribute('inert', !open);
    if (open) sidebar.removeAttribute('aria-hidden');
    else sidebar.setAttribute('aria-hidden', 'true');
  }
  const name = workspacePanelName();
  const label = `${open ? 'Сховати' : 'Показати'} ${name.toLocaleLowerCase('uk-UA')}`;
  document.querySelectorAll('[data-toggle-panel="scenes"]').forEach(btn => {
    btn.setAttribute('aria-expanded', String(open));
    btn.setAttribute('aria-label', label);
    btn.setAttribute('title', `${label} (${panelShortcutLabel()})`);
  });
}

let workspacePanelAnimTimer = 0;

/**
 * Перемикає робочу колонку. Не перемальовує екран: сітка, вміст колонки
 * й читалка переходять у новий стан на місці, тож анімація не збивається,
 * а фокус і прокручування лишаються там, де були.
 */
export function toggleWorkspacePanel(options = {}) {
  const source = options.source || 'header';
  const y = window.scrollY || 0;
  const sidebar = document.getElementById('desktop-scenes-sidebar');
  const focusWasInSidebar = !!(sidebar && sidebar.contains(document.activeElement));
  const workspace = document.querySelector('.desktop-workspace');
  if (workspace) {
    // Transition лише на час перемикання: відкриття картки слова та ресайз
    // не мають анімувати доріжки сітки.
    workspace.classList.add('is-panel-animating');
    void workspace.offsetWidth;
    window.clearTimeout(workspacePanelAnimTimer);
    workspacePanelAnimTimer = window.setTimeout(() => {
      workspace.classList.remove('is-panel-animating');
    }, 320);
  }
  state.panels.scenes = !state.panels.scenes;
  persistUI();
  syncWorkspacePanelDom();
  // Клавіатурний шорткат унизу сторінки не смикає фокус на шапку, якої не видно.
  const barRevealed = !!(getDesktopReaderBar() && getDesktopReaderBar().classList.contains('is-revealed'));
  const btn = document.querySelector(
    source === 'bar' || (focusWasInSidebar && barRevealed)
      ? '[data-desktop-reader-bar] [data-toggle-panel="scenes"]'
      : 'header [data-toggle-panel="scenes"]'
  );
  if (btn && (source === 'bar' || y <= STICKY_TOP_SHOW || (focusWasInSidebar && barRevealed))) {
    btn.focus({ preventScroll: true });
  }
}

function workspacePanelAttrs() {
  return `data-panel-scenes="${state.panels.scenes ? 'open' : 'closed'}"`;
}

function hiddenPanelAttrs(hidden) {
  return hidden ? 'inert aria-hidden="true"' : '';
}

const PANEL_SHORTCUT_MAC = /Mac|iPhone|iPad/.test(navigator.platform || '');

function panelShortcutLabel() {
  return `${PANEL_SHORTCUT_MAC ? '⌘' : 'Ctrl'}\\`;
}

function workspacePanelName() {
  return state.catalogSection === 'chamber' ? 'Номери' : 'Сцени';
}

/** Кнопка робочої колонки в шапці читалки та в компактній смузі, що виїжджає. */
function renderPanelToggle(variant = 'header') {
  const open = state.panels.scenes;
  const name = workspacePanelName();
  const label = `${open ? 'Сховати' : 'Показати'} ${name.toLocaleLowerCase('uk-UA')}`;
  return `
    <button type="button" data-toggle-panel="scenes" data-toggle-source="${variant}" aria-expanded="${open}" aria-controls="desktop-scenes-sidebar" aria-label="${label}" title="${label} (${panelShortcutLabel()})"
      class="min-h-[44px] h-11 shrink-0 px-3.5 rounded-full bg-card border border-borderline text-ink hover:bg-elevated hover:border-accent/40 transition inline-flex items-center gap-2">
      <svg viewBox="0 0 24 24" aria-hidden="true" class="w-[18px] h-[18px]" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M9 4v16"/></svg>
      <span class="text-xs font-semibold">${escapeHTML(name)}</span>
    </button>
  `;
}

/**
 * Компактна смуга орієнтації на десктопі. Не займає місце в потоці:
 * з'являється зверху при виразному прокручуванні вгору (флік або ≥160px), далі
 * лишається на місці, поки сторінка прокручена нижче шапки; на самому верху зникає.
 * Містить перемикач колонки, «де я?» та сусідні сцени, поки шапка й бічна колонка
 * зникли з очей.
 */
function renderReaderContextStrip(labelHtml, prev, next) {
  const navBtn = (item, direction) => {
    if (!item) return '';
    const arrow = direction < 0
      ? '<path d="M15 18l-6-6 6-6"/>'
      : '<path d="M9 18l6-6-6-6"/>';
    const arrowHtml = `<svg viewBox="0 0 24 24" aria-hidden="true" class="w-4 h-4 shrink-0" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${arrow}</svg>`;
    return `
      <button type="button" ${item.attr}="${escapeHTML(item.value)}" aria-label="${escapeHTML(item.aria)}" title="${escapeHTML(item.aria)}"
        class="min-h-[44px] h-11 px-3 rounded-full bg-card border border-borderline text-xs font-semibold text-ink hover:border-accent/40 hover:bg-elevated transition flex items-center gap-1.5 shrink-0">
        ${direction < 0 ? arrowHtml : ''}<span class="max-w-[9rem] truncate">${escapeHTML(item.label)}</span>${direction > 0 ? arrowHtml : ''}
      </button>
    `;
  };
  return `
    <div class="desktop-reader-bar" data-desktop-reader-bar aria-hidden="true" inert>
      <div class="flex items-center gap-2 px-7 py-2">
        ${renderPanelToggle('bar')}
        <div class="min-w-0 flex-1 px-1 text-xs text-muted truncate">${labelHtml}</div>
        ${navBtn(prev, -1)}
        ${navBtn(next, 1)}
      </div>
    </div>
  `;
}

function renderOperaContextStrip(opera, scene) {
  const nav = getOperaSceneNav(opera, scene.id);
  const item = (sc, direction) => sc ? {
    attr: 'data-nav-scene',
    value: sc.id,
    direction,
    label: getSceneNumber(sc) || 'Сцена',
    aria: `${direction < 0 ? 'Попередній номер' : 'Наступний номер'}: ${getSceneNumber(sc) || ''} ${getSceneTitleDisplay(sc) || ''}`.trim()
  } : null;
  const label = `
    <span class="font-semibold text-accent">${escapeHTML(getOperaTitle(opera))}</span>
    <span> · ${escapeHTML(scene.actMeta ? getActTitle(scene.actMeta) : pickLabel(scene, 'actTitle', 'actTitleOriginal'))}</span>
    <span> · ${escapeHTML(getSceneNumber(scene))}</span>
    ${state.pieceView && state.pieceView.sceneId === scene.id ? `<span> · ${escapeHTML(state.pieceView.kindLabel || 'Номер')}</span>` : ''}
  `;
  return renderReaderContextStrip(label, item(nav.prev, -1), item(nav.next, 1));
}

function renderChamberContextStrip(work, scene) {
  const nav = getChamberNavigation(work);
  const index = nav.findIndex(entry => entry.id === (scene && scene.id));
  const item = (entry, direction) => entry ? {
    attr: 'data-chamber-nav',
    value: direction < 0 ? '-1' : '1',
    direction,
    label: getSceneNumber(entry) || '№',
    aria: `${direction < 0 ? 'Попередній номер' : 'Наступний номер'}: ${getSceneNumber(entry) || ''} ${getSceneTitleDisplay(entry) || ''}`.trim()
  } : null;
  const label = `
    <span class="font-semibold text-accent">${escapeHTML(getOperaTitle(work))}</span>
    <span> · ${escapeHTML(getSceneNumber(scene) || '')}</span>
    ${scene && getChamberKey(scene) ? `<span> · ${escapeHTML(getChamberKey(scene))}</span>` : ''}
  `;
  return renderReaderContextStrip(label, item(index > 0 ? nav[index - 1] : null, -1), item(index >= 0 && index < nav.length - 1 ? nav[index + 1] : null, 1));
}

function syncReaderViewport() {
  const active = isReaderModeActive();
  const meta = document.querySelector('meta[name="viewport"]');
  if (meta) meta.setAttribute('content', active ? READER_VIEWPORT : BASE_VIEWPORT);
  document.documentElement.toggleAttribute('data-reader', active);
  const app = document.getElementById('app');
  if (app) app.classList.toggle('app-reader', active);
}

export function render() {
  const app = document.getElementById('app');
  workMenuOpenId = '';
  chamberRowMenuKey = '';
  readerModeExitPending = false;
  const preservedScrolls = capturePreservedScrolls();
  const opera = getSelectedOpera();
  const validRoles = ['all', ...((opera && opera.roles) || []).map(r => r.id)];
  if (!validRoles.includes(state.selectedRoleId)) state.selectedRoleId = 'all';

  const chamber = state.catalogSection === 'chamber';
  app.dataset.screen = state.screen;
  if (!isReaderModeActive()) {
    if (state.readerMode) state.readerMode = false;
    readerBarRevealed = false;
  }
  syncReaderViewport();
  if (state.screen === 'home') {
    app.innerHTML = renderHome();
    bindHomeEvents();
    noteNavigation();
    return;
  }
  if (isDesktopViewport()) {
    app.innerHTML = renderDesktopWorkspace();
    bindDesktopEvents();
    bindDesktopInspectorEvents();
  } else {
    if (state.screen === 'catalog') {
      app.innerHTML = chamber
        ? renderChamberCatalogScreen()
        : state.catalogSection === 'arias'
          ? renderAriasCatalogScreen()
          : state.catalogSection === 'local'
            ? renderLocalCatalogScreen()
            : renderCatalogScreen();
      bindCatalogEvents();
    } else if (state.screen === 'scenes') {
      app.innerHTML = chamber ? renderChamberScenesScreen() : renderScenesScreen();
      bindScenesEvents();
    } else {
      app.innerHTML = chamber ? renderChamberReaderScreen() : renderReaderScreen();
      bindReaderEvents();
    }
  }
  restorePreservedScrolls(preservedScrolls);
  syncMobileSticky();
  syncDesktopReaderBar();
  bindChamberControls();
  bindLocalLibraryControls();
  bindWorkMenuControls();
  bindChamberRowMenus();
  bindThemeButtons();
  bindSettingsMenu();
  bindActLoadControls();
  bindSearchClearButtons();
  bindHomeButton();
  applyPendingHighlight();
  applyPendingPieceScroll();
  noteNavigation();
}

export function applyPendingPieceScroll() {
  const target = state.pendingPieceScroll;
  if (!target) return;
  state.pendingPieceScroll = null;

  requestAnimationFrame(() => {
    let el = null;
    if (target.lineId) el = document.getElementById(`line-${target.lineId}`);
    if (!el && target.pieceId) {
      el = Array.from(document.querySelectorAll('[data-line-id][data-piece-id]'))
        .find(node => node.dataset.pieceId === target.pieceId) || null;
    }
    if (!el) return;
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    el.classList.add('line-highlight');
    setTimeout(() => el.classList.remove('line-highlight'), 2800);
  });
}

export function renderChamberEntryButton(variant = 'header') {
  const active = state.catalogSection === 'chamber';
  const base = variant === 'compact'
    ? 'min-h-[44px] px-3 rounded-xl border text-[10px] font-semibold'
    : 'min-h-[34px] px-3 rounded-xl border text-xs font-semibold';
  return `
    <button type="button" data-open-chamber-catalog aria-pressed="${active}" title="Окремі романси та вокальні цикли"
      class="${base} transition whitespace-nowrap ${
        active ? 'bg-accentSolid text-accentInk border-accent shadow-xs' : 'bg-card text-ink border-borderline hover:border-accent/50'
      }">Камерний вокал</button>
  `;
}

export function renderAriasEntryButton(variant = 'header') {
  const active = state.catalogSection === 'arias';
  const base = variant === 'compact'
    ? 'min-h-[44px] px-3 rounded-xl border text-[10px] font-semibold'
    : 'min-h-[34px] px-3 rounded-xl border text-xs font-semibold';
  return `
    <button type="button" data-open-arias-catalog aria-pressed="${active}" title="Арії з опер за фільтром «Тільки арії»"
      class="${base} transition whitespace-nowrap ${
        active ? 'bg-accentSolid text-accentInk border-accent shadow-xs' : 'bg-card text-ink border-borderline hover:border-accent/50'
      }">Арії</button>
  `;
}

export function renderLocalEntryButton(variant = 'header') {
  const count = downloadedWorks.size + localModuleEntries.size;
  const active = state.catalogSection === 'local' || (state.returnToLocal && state.screen !== 'catalog');
  const base = variant === 'compact'
    ? 'min-h-[44px] px-3 rounded-xl border text-[10px] font-semibold'
    : 'min-h-[34px] px-3 rounded-xl border text-xs font-semibold';
  return `
    <button type="button" data-open-local-catalog aria-pressed="${active}" title="Завантажені твори та локальні модулі на цьому пристрої"
      class="${base} transition whitespace-nowrap ${
        active ? 'bg-accentSolid text-accentInk border-accent shadow-xs' : 'bg-card text-ink border-borderline hover:border-accent/50'
      }">Бібліотека${count ? ` · ${count}` : ''}</button>
  `;
}

export function renderSectionNavButtons(variant = 'header') {
  const gap = variant === 'compact' ? 'gap-1' : 'gap-1.5';
  return `<div class="flex flex-wrap items-center ${gap}">${renderChamberEntryButton(variant)}${renderAriasEntryButton(variant)}${renderLocalEntryButton(variant)}</div>`;
}

export function bindHomeButton() {
  document.querySelectorAll('[data-go-home]').forEach(btn => {
    if (btn.dataset.homeBound === '1') return;
    btn.dataset.homeBound = '1';
    btn.addEventListener('click', () => {
      stopPronunciation();
      resetToHome(() => {
        openHome();
        render();
        window.scrollTo(0, 0);
      });
    });
  });
}

let settingsMenuOpen = false;

function setSettingsMenuOpen(open) {
  settingsMenuOpen = !!open;
  document.querySelectorAll('[data-settings-panel]').forEach(node => node.classList.toggle('hidden', !settingsMenuOpen));
  document.querySelectorAll('[data-toggle-settings]').forEach(node => node.setAttribute('aria-expanded', String(settingsMenuOpen)));
}

export function renderSettingsMenu(variant = 'desktop') {
  const mobile = variant === 'mobile';
  return `
    <div class="relative shrink-0" data-settings-root>
      <button type="button" data-toggle-settings aria-label="Налаштування" title="Налаштування" aria-expanded="${settingsMenuOpen}"
        class="w-11 h-11 shrink-0 rounded-full bg-card border border-borderline text-ink flex items-center justify-center hover:bg-elevated hover:border-accent/50 transition">
        <svg viewBox="0 0 24 24" aria-hidden="true" class="w-5 h-5" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/></svg>
      </button>
      <div data-settings-panel class="${settingsMenuOpen ? '' : 'hidden '}absolute right-0 top-[calc(100%+0.5rem)] z-50 ${mobile ? 'w-[min(20rem,calc(100vw-2rem))]' : 'w-72'} rounded-2xl border border-borderline bg-card shadow-lg p-3.5 space-y-3">
        <div>
          <div class="text-[10px] font-bold uppercase text-muted px-1">Тема</div>
          <div class="mt-1.5">${renderThemeSwitcher()}</div>
        </div>
        <div>
          <div class="text-[10px] font-bold uppercase text-muted px-1">Підписи</div>
          <div class="mt-1.5">${renderLabelModeSwitcher()}</div>
        </div>
      </div>
    </div>
  `;
}

export function bindSettingsMenu() {
  document.querySelectorAll('[data-settings-root]').forEach(root => {
    const button = root.querySelector('[data-toggle-settings]');
    const panel = root.querySelector('[data-settings-panel]');
    if (!button || !panel) return;
    button.addEventListener('click', event => {
      event.stopPropagation();
      const willOpen = !settingsMenuOpen;
      if (!willOpen) {
        if (!requestBack()) setSettingsMenuOpen(false);
        return;
      }
      setSettingsMenuOpen(true);
      pushOverlay(
        'settings-menu',
        () => setSettingsMenuOpen(false),
        () => settingsMenuOpen && !!document.querySelector('[data-settings-panel]:not(.hidden)')
      );
    });
    panel.addEventListener('click', event => event.stopPropagation());
  });
  if (!document.body.dataset.settingsOutsideBound) {
    document.body.dataset.settingsOutsideBound = 'true';
    // Фаза перехоплення: тап поза меню лише закриває меню й не дістається
    // елементу під ним (картці слова, кнопці навігації тощо). Інакше клік
    // встигав відкрити іншу накладку чи екран, а requestBack() одразу
    // відкочував цей крок - виходило «відкрилось і моментально закрилось».
    document.addEventListener('click', (event) => {
      if (!settingsMenuOpen) return;
      if (event.target instanceof Element && event.target.closest('[data-settings-root]')) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      if (!requestBack()) setSettingsMenuOpen(false);
    }, true);
  }
}

export function renderReaderSkeleton(variant = 'desktop') {
  const desktop = variant === 'desktop';
  const count = desktop ? 4 : 3;
  const bar = 'rounded-md bg-elevated animate-pulse';
  const cards = Array.from({ length: count }).map(() => `
    <div class="${desktop ? 'p-6' : 'p-4'} bg-card border border-borderline rounded-2xl" aria-hidden="true">
      <div class="flex items-start ${desktop ? 'gap-4' : 'gap-3'}">
        <div class="w-6 h-4 ${bar} shrink-0"></div>
        <div class="flex-1 min-w-0 space-y-3">
          <div class="flex flex-wrap gap-2">
            <div class="h-4 w-16 ${bar}"></div>
            <div class="h-4 w-28 ${bar}"></div>
          </div>
          <div class="flex flex-wrap gap-2">
            <div class="h-8 w-16 ${bar}"></div>
            <div class="h-8 w-24 ${bar}"></div>
            <div class="h-8 w-20 ${bar}"></div>
            ${desktop ? `<div class="h-8 w-28 ${bar}"></div>` : ''}
          </div>
          <div class="h-3 w-3/4 ${bar}"></div>
        </div>
      </div>
    </div>
  `).join('');
  return `
    <div class="${desktop ? 'space-y-4' : 'space-y-3'}" role="status" aria-live="polite" aria-label="Завантаження тексту дії">
      <div class="flex items-center gap-2 px-1 text-xs font-semibold text-muted">
        <span class="inline-block w-3.5 h-3.5 rounded-full border-2 border-borderline border-t-accent animate-spin" aria-hidden="true"></span>
        <span>Завантаження тексту дії…</span>
      </div>
      ${cards}
    </div>
  `;
}

export function renderActLoadErrorCard(opera, info, variant = 'desktop') {
  const desktop = variant === 'desktop';
  return `
    <div class="bg-card border border-borderline rounded-2xl ${desktop ? 'p-8' : 'p-6'} text-center space-y-3" role="alert">
      <div class="w-12 h-12 rounded-2xl bg-goldSoft text-gold border border-gold/25 font-serif text-2xl font-bold flex items-center justify-center mx-auto" aria-hidden="true">!</div>
      <div class="font-serif ${desktop ? 'text-xl' : 'text-lg'} font-semibold text-ink">Не вдалося завантажити текст дії</div>
      <p class="text-sm text-muted max-w-md mx-auto leading-relaxed">Репліки не зникли — файл дії не завантажився. Перевірте з’єднання з інтернетом і спробуйте ще раз.</p>
      ${info && info.file ? `<p class="text-[11px] text-muted/80 font-mono break-all">${escapeHTML(info.file)}</p>` : ''}
      <button type="button" data-retry-act="${escapeHTML(info && info.file || '')}" data-retry-opera="${escapeHTML(opera && opera.id || '')}"
        class="min-h-[40px] px-4 rounded-xl bg-ink text-paper text-xs font-semibold hover:opacity-90 transition">Повторити</button>
    </div>
  `;
}

function renderActListLoadingRow(variant = 'desktop') {
  const mobile = variant === 'mobile';
  const bar = 'rounded-md bg-elevated animate-pulse';
  return `
    <div class="${mobile ? 'p-3' : 'p-2.5'} rounded-xl border border-borderline bg-elevated/30 space-y-2" role="status" aria-label="Завантаження дії">
      <div class="flex items-center gap-2 text-[11px] font-semibold text-muted">
        <span class="inline-block w-3 h-3 rounded-full border-2 border-borderline border-t-accent animate-spin" aria-hidden="true"></span>
        <span>Завантаження дії…</span>
      </div>
      <div class="h-3 w-2/3 ${bar}"></div>
      <div class="h-3 w-1/2 ${bar}"></div>
    </div>
  `;
}

function renderActListErrorRow(opera, info, variant = 'desktop') {
  const mobile = variant === 'mobile';
  return `
    <div class="${mobile ? 'p-3' : 'p-2.5'} rounded-xl border border-gold/35 bg-goldSoft/25 space-y-2" role="alert">
      <div class="text-xs font-semibold text-ink">Не вдалося завантажити дію</div>
      <div class="text-[11px] text-muted">Текст номера з’явиться після повторної спроби.</div>
      <button type="button" data-retry-act="${escapeHTML(info.file || '')}" data-retry-opera="${escapeHTML(opera.id || '')}"
        class="min-h-[34px] px-3 rounded-lg bg-ink text-paper text-[11px] font-semibold">Повторити</button>
    </div>
  `;
}

async function loadAllOperaActs(opera) {
  if (!opera) return [];
  return Promise.all((opera.acts || []).map(act =>
    ensureActLoaded(opera, ((act.scenes || [])[0] || {}).id || '')
  ));
}

export async function retryActLoad(operaId, file) {
  const opera = getWorkById(operaId) || getSelectedOpera();
  if (!opera || !file) return;
  const act = (opera.acts || []).find(item => item.file === file) || null;
  const firstSceneId = act && act.scenes && act.scenes[0] ? act.scenes[0].id : '';
  if (!firstSceneId) return;
  const activeId = getActiveSceneId();
  const activeAct = findActMetaBySceneId(opera, activeId);
  const affectsActive = !!(activeAct && activeAct.file === file);
  if (affectsActive) state.currentLoadedAct = null;
  const retryPromise = ensureActLoaded(opera, firstSceneId, { force: true });
  render();
  const data = await retryPromise;
  if (affectsActive) {
    state.currentLoadedAct = data && (data.scenes || []).some(scene => scene.id === activeId) ? data : null;
  }
  render();
}

export function bindActLoadControls() {
  document.querySelectorAll('[data-retry-act]').forEach(btn => {
    btn.addEventListener('click', () => {
      retryActLoad(btn.dataset.retryOpera || '', btn.dataset.retryAct || '');
    });
  });
  document.querySelectorAll('[data-retry-arias]').forEach(btn => {
    btn.addEventListener('click', () => {
      retryAriasCatalog();
    });
  });
}

export function renderChamberTypeFilter(variant = 'desktop') {
  const options = [{ id: 'all', label: 'Усі' }, ...CHAMBER_TYPES.map(type => ({ id: type.id, label: type.label }))];
  const base = variant === 'desktop'
    ? 'px-3 py-1.5 rounded-lg text-xs font-semibold border transition'
    : 'px-2.5 py-1 rounded-lg text-[11px] font-semibold border transition whitespace-nowrap';
  return `
    <div class="flex flex-wrap gap-2" role="group" aria-label="Тип камерного твору">
      ${options.map(option => `
        <button type="button" data-chamber-type-filter="${option.id}" aria-pressed="${state.chamberTypeFilter === option.id}" class="${base} min-h-[44px] ${
          state.chamberTypeFilter === option.id ? 'bg-ink text-paper border-ink' : 'bg-card text-muted border-borderline hover:text-ink'
        }">${option.label}</button>
      `).join('')}
    </div>
  `;
}

export function getFilteredChamberWorks() {
  return getChamberWorksByRecent().filter(work => state.chamberTypeFilter === 'all' || work.chamberType === state.chamberTypeFilter);
}

/** Контекстний напис у шапці: відповідає розділу, у якому зараз користувач. */
export function getHeaderContextLabel() {
  if (state.screen === 'home') return 'Головна';
  if (state.catalogSection === 'arias') return 'Арії з опер';
  if (state.catalogSection === 'opera' && state.returnToArias && state.screen !== 'catalog') return 'Арії з опер';
  if (state.catalogSection === 'local' || state.returnToLocal) return 'Моя бібліотека';
  if (state.catalogSection === 'chamber') return 'Камерний вокал';
  return 'Каталог опер';
}

export function renderDesktopHeader(options = {}) {
  const { reading = false } = options;
  const contextLabel = getHeaderContextLabel();
  // У читалці шапка — у потоці: при прокручуванні вниз вона природно їде з контентом,
  // а компактна смуга з контекстом сцени з'являється при прокручуванні вгору.
  // У каталозі шапка лишається липкою, бо це навігація розділу.
  const headerClass = reading
    ? 'bg-paper border-b border-borderline px-7 h-[72px] flex items-center justify-between gap-4'
    : 'sticky top-0 z-30 bg-paper/95 backdrop-blur-sm border-b border-borderline px-7 h-[72px] flex items-center justify-between gap-4';
  return `
    <header class="${headerClass}">
      <div class="flex items-center gap-3.5 min-w-0">
        <h1 class="m-0 min-w-0">
          <button type="button" data-go-home aria-label="Libretto Studio — на головну" title="На головну"
            class="brand-home group flex items-center gap-3.5 min-w-0 min-h-[44px] -m-1.5 p-1.5 rounded-2xl text-left hover:bg-elevated/70">
            <span class="brand-mark w-10 h-10 rounded-xl bg-accentSolid text-accentInk font-serif font-bold text-lg flex items-center justify-center shadow-xs shrink-0">L</span>
            <span class="min-w-0">
              <span class="flex items-center gap-2.5 flex-wrap">
                <span class="text-lg font-bold tracking-tight text-ink whitespace-nowrap">Libretto Studio</span>
                <span class="inline-flex items-center px-2.5 py-0.5 rounded-full bg-goldSoft border border-gold/30 text-gold text-[10px] font-bold uppercase tracking-wide whitespace-nowrap">${escapeHTML(contextLabel)}</span>
              </span>
              <span class="block text-xs text-muted">Каталог опер і не тільки :)</span>
            </span>
          </button>
        </h1>
      </div>

      <div class="flex items-center gap-3 flex-wrap justify-end">
        ${reading ? renderPanelToggle('header') : ''}
        ${state.screen === 'catalog' ? renderSectionNavButtons() : ''}
        ${renderSettingsMenu('desktop')}
      </div>
    </header>
  `;
}

export function renderDesktopSearchBox() {
  return `
    <div class="relative">
      <input id="desktop-search" type="text" value="${escapeHTML(state.searchQuery)}" placeholder="Пошук опери, сцени, рядка, слова..."
        class="w-full min-h-[44px] pl-4 pr-11 py-2.5 rounded-xl bg-card border border-borderline text-sm text-ink focus:outline-none focus:border-accent" />
      <button type="button" data-clear-search="desktop-search" aria-label="Очистити пошук" title="Очистити пошук"
        class="absolute right-2 top-1/2 -translate-y-1/2 w-8 h-8 rounded-full flex items-center justify-center text-muted hover:text-ink hover:bg-elevated transition text-lg leading-none ${state.searchQuery ? '' : 'hidden'}">✕</button>
    </div>
  `;
}

export function renderDesktopSearchResults(searchResults) {
  return `
    <div class="space-y-2">
      <div class="flex items-center justify-between px-1">
        <span class="text-[11px] font-bold uppercase text-muted">Результати пошуку</span>
        <span class="text-[11px] text-muted">${searchResults.length}${searchResults.length === 60 ? '+' : ''}</span>
      </div>
      ${searchResults.length === 0 ? `
        <div class="bg-card border border-borderline rounded-xl px-3 py-3 text-xs text-muted">Нічого не знайдено. Пошук охоплює поточний розділ і вже завантажені дії.</div>
      ` : searchResults.map((result, resultIdx) => `
        <button type="button" data-search-result="${resultIdx}" data-result-opera="${escapeHTML(result.operaId)}" data-result-scene="${escapeHTML(result.sceneId)}" data-result-line="${escapeHTML(result.lineId || '')}"
          class="search-snippet w-full text-left bg-card border border-borderline hover:border-accent/50 rounded-xl px-3 py-2.5 transition">
          <div class="flex items-center justify-between gap-2">
            <span class="text-[10px] font-bold uppercase text-accent">${escapeHTML(result.label)}</span>
            <span class="text-[10px] text-muted shrink-0">${escapeHTML(result.meta || '')}</span>
          </div>
          <div class="text-xs font-semibold text-ink mt-1 truncate">${escapeHTML(result.title || '')}</div>
          <div class="text-[11px] text-muted leading-relaxed mt-1">${result.snippet}</div>
        </button>
      `).join('')}
    </div>
  `;
}

export function renderDesktopCatalog() {
  const q = state.searchQuery.trim();
  const searchResults = collectSearchResults(q);
  const languages = ['Усі', ...Array.from(new Set(getOperas().map(op => pickLabel(op, 'language', 'languageOriginal')).filter(Boolean)))];
  if (!languages.includes(state.languageFilter)) state.languageFilter = 'Усі';
  const filteredOperas = getOperasByRecent().filter(op => {
    const matchesLang = state.languageFilter === 'Усі' || pickLabel(op, 'language', 'languageOriginal') === state.languageFilter;
    return matchesLang;
  });

  return `<div class="min-h-screen">
    ${renderDesktopHeader()}
    <main class="px-7 py-10 flex justify-center">
      <div class="w-full max-w-[1080px] space-y-7">
        <div class="text-center max-w-2xl mx-auto space-y-3">
          <span class="inline-flex px-2.5 py-0.5 rounded-md bg-accentSoft text-accent text-[11px] font-bold uppercase tracking-wide">Каталог</span>
          <h2 class="font-serif text-4xl font-semibold text-ink">Оберіть оперу</h2>
          <p class="text-sm text-muted leading-relaxed">Почніть із твору, потім оберіть музичний номер. Список опер перейде ліворуч, а номери залишаться посередині.</p>
          ${renderDesktopSearchBox()}
          <div class="flex flex-wrap justify-center gap-1.5">
            ${languages.map(lang => `
              <button data-lang="${lang}" class="desktop-lang-chip px-3 py-1.5 rounded-lg text-xs font-semibold border transition ${
                state.languageFilter === lang ? 'bg-ink text-paper border-ink' : 'bg-card text-muted border-borderline hover:text-ink'
              }">${lang}</button>
            `).join('')}
          </div>
        </div>

        ${q ? `<div class="max-w-3xl mx-auto">${renderDesktopSearchResults(searchResults)}</div>` : ''}

        <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
          ${filteredOperas.map(op => {
            const sceneCount = (op.acts || []).reduce((sum, act) => sum + (act.scenes || []).length, 0);
            const actCount = (op.acts || []).length;
            return `
              <article class="catalog-work-card">
                <button type="button" data-open-opera="${op.id}" class="catalog-work-open group">
                  <div class="flex items-start justify-between gap-3">
                    <div class="min-w-0">
                      <div class="flex items-center gap-2 flex-wrap">
                        <span class="text-[11px] text-accent font-bold uppercase">${escapeHTML(getOperaComposer(op))}</span>
                        <span class="contents" data-catalog-badge="${escapeHTML(op.id)}">${renderCatalogAvailabilityBadge(op)}</span>
                        <span class="text-[11px] px-2 py-0.5 rounded bg-navySoft text-navy font-semibold">${escapeHTML(getOperaLanguage(op))}</span>
                        ${op.catalogNumber ? `<span class="text-[11px] px-2 py-0.5 rounded bg-goldSoft text-gold border border-gold/25 font-semibold">${escapeHTML(op.catalogNumber)}</span>` : ''}
                      </div>
                      <div class="font-serif text-2xl font-semibold text-ink mt-2 leading-tight">${escapeHTML(getOperaTitle(op))}</div>
                      ${getOperaSubtitle(op) ? `<div class="font-serif italic text-sm text-muted mt-1">${escapeHTML(getOperaSubtitle(op))}</div>` : ''}
                      <div class="text-xs text-muted mt-3">${actCount} ${pluralUk(actCount, 'дія', 'дії', 'дій')} · ${sceneCount} ${pluralUk(sceneCount, 'сцена', 'сцени', 'сцен')}</div>
                    </div>
                  </div>
                </button>
                <div class="catalog-work-actions">
                  ${renderDownloadNote(op)}
                </div>
              </article>
            `;
          }).join('')}
        </div>
      </div>
    </main>
  </div>`;
}

export function renderDesktopChamberCatalog() {
  const q = state.searchQuery.trim();
  const searchResults = collectSearchResults(q);
  const works = getFilteredChamberWorks();

  return `<div class="min-h-screen">
    ${renderDesktopHeader()}
    <main class="px-7 py-10 flex justify-center">
      <div class="w-full max-w-[1080px] space-y-7">
        <div class="flex items-center justify-between gap-3 flex-wrap">
          <button type="button" data-back-to-opera-catalog class="min-h-[40px] px-3 rounded-xl bg-card border border-borderline text-xs font-semibold text-ink hover:bg-elevated transition">← Каталог опер</button>
          <span class="inline-flex px-2.5 py-0.5 rounded-md bg-navySoft text-navy text-[11px] font-bold uppercase tracking-wide">Окремий розділ</span>
        </div>

        <div class="text-center max-w-2xl mx-auto space-y-3">
          <span class="inline-flex px-2.5 py-0.5 rounded-md bg-accentSoft text-accent text-[11px] font-bold uppercase tracking-wide">Камерний вокал</span>
          <h2 class="font-serif text-4xl font-semibold text-ink">Оберіть твір</h2>
          <p class="text-sm text-muted leading-relaxed">Романси та вокальні цикли. Додайте потрібні номери до вибраних, щоб працювати лише з ними.</p>
          ${renderDesktopSearchBox()}
          <div class="flex justify-center">${renderChamberTypeFilter('desktop')}</div>
        </div>

        ${q ? `<div class="max-w-3xl mx-auto">${renderDesktopSearchResults(searchResults)}</div>` : ''}

        ${works.length === 0 ? `
          <div class="max-w-2xl mx-auto bg-card border border-borderline rounded-2xl p-8 text-center">
            <div class="font-serif text-xl font-semibold text-ink">Творів цього типу ще немає</div>
            <p class="text-sm text-muted mt-2">Додайте камерний твір у розділі «Моя бібліотека» або змініть фільтр.</p>
            <button type="button" data-chamber-type-filter="all" class="mt-4 min-h-[40px] px-4 rounded-xl bg-ink text-paper text-xs font-semibold">Показати всі</button>
          </div>
        ` : `
          <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
            ${works.map(work => {
              const numbers = getChamberNumbers(work);
              return `
                <article class="catalog-work-card">
                  <button type="button" data-open-chamber-work="${escapeHTML(work.id)}" class="catalog-work-open group">
                    <div class="flex items-start justify-between gap-3">
                      <div class="min-w-0">
                        <div class="flex items-center gap-2 flex-wrap">
                          <span class="text-[11px] text-accent font-bold uppercase">${escapeHTML(getOperaComposer(work))}</span>
                          <span class="contents" data-catalog-badge="${escapeHTML(work.id)}">${renderCatalogAvailabilityBadge(work)}</span>
                          <span class="text-[11px] px-2 py-0.5 rounded bg-navySoft text-navy font-semibold">${escapeHTML(getChamberTypeLabel(work))}</span>
                          <span class="text-[11px] px-2 py-0.5 rounded bg-goldSoft text-gold border border-gold/25 font-semibold">${escapeHTML(getOperaLanguage(work))}</span>
                        </div>
                        <div class="font-serif text-2xl font-semibold text-ink mt-2 leading-tight">${escapeHTML(getOperaTitle(work))}</div>
                        ${getOperaSubtitle(work) ? `<div class="font-serif italic text-sm text-muted mt-1">${escapeHTML(getOperaSubtitle(work))}</div>` : ''}
                        <div class="text-xs text-muted mt-3">
                          ${work.catalogNumber ? `${escapeHTML(work.catalogNumber)} · ` : ''}${numbers.length} ${pluralUk(numbers.length, 'номер', 'номери', 'номерів')}${work.librettist ? ` · ${escapeHTML(work.librettist)}` : ''}
                        </div>
                      </div>
                    </div>
                  </button>
                  <div class="catalog-work-actions">
                    ${renderDownloadNote(work)}
                  </div>
                </article>
              `;
            }).join('')}
          </div>
        `}
      </div>
    </main>
  </div>`;
}

export function renderChamberNumberRow(work, scene, options = {}) {
  const selected = options.selection ? options.selection.has(scene.id) : false;
  const active = scene.id === getActiveSceneId();
  const compact = options.variant === 'mobile';
  const selectionView = getEffectiveChamberView() === 'selection';
  const showSelectedMark = selected && !selectionView;
  const number = getSceneNumber(scene);
  const key = getChamberKey(scene);
  const menuId = `chamber-row-menu-${escapeHTML(work.id)}-${escapeHTML(scene.id)}`;
  const menuKey = `${work.id}:${scene.id}`;

  return `
    <div class="chamber-row-card ${active ? 'chamber-row-card--active ' : ''}rounded-xl border transition ${active ? 'bg-card border-accent shadow-xs' : 'border-transparent hover:bg-card/80'}">
      <div class="flex items-start gap-1 p-1">
        <button type="button" data-chamber-open-scene="${escapeHTML(scene.id)}" class="flex-1 min-w-0 text-left px-2.5 py-2 rounded-lg">
          <div class="flex items-center justify-between gap-2">
            <span class="text-[11px] font-semibold ${active ? 'text-accent' : 'text-muted'}">${escapeHTML(number)}</span>
          </div>
          <div class="font-serif ${compact ? 'text-base' : 'text-sm'} font-semibold text-ink mt-1 leading-snug">${escapeHTML(getSceneTitleDisplay(scene))}${showSelectedMark ? '<span class="ml-0.5 align-super relative -top-0.5 text-[9px] leading-none text-accent opacity-50" role="img" aria-label="У вибраних" title="У вибраних">★</span>' : ''}</div>
          ${key ? `<div class="text-[10px] font-mono text-navy mt-1">${escapeHTML(key)}</div>` : ''}
        </button>
        <div class="work-menu">
          <button type="button" class="work-menu-toggle" data-chamber-row-menu-toggle="${escapeHTML(menuKey)}"
            id="${menuId}-toggle" aria-label="Більше дій для номера ${escapeHTML(number)}" title="Більше дій"
            aria-haspopup="menu" aria-expanded="false" aria-controls="${menuId}">${renderLocalIcon('more', 'w-5 h-5')}</button>
        </div>
      </div>
      <div id="${menuId}" class="work-menu-panel work-menu-panel--row" data-chamber-row-menu-panel role="menu"
        aria-labelledby="${menuId}-toggle" hidden>
        <button type="button" role="menuitem" data-chamber-toggle-select="${escapeHTML(scene.id)}" aria-pressed="${selected}" class="work-menu-item">
          ${renderLocalIcon(selected ? 'check' : 'plus', 'w-4 h-4')}
          <span>${selected ? 'У вибраних' : 'До вибраних'}</span>
        </button>
      </div>
    </div>
  `;
}

export function renderChamberEmptyReader(work, message, actions = '') {
  return `
    <div class="bg-card border border-borderline rounded-2xl p-8 text-center space-y-3">
      <div class="w-12 h-12 rounded-2xl bg-accentSoft text-accent font-serif text-xl font-bold flex items-center justify-center mx-auto">♪</div>
      <div class="font-serif text-xl font-semibold text-ink">${escapeHTML(message)}</div>
      <p class="text-sm text-muted max-w-md mx-auto">${work ? `«${escapeHTML(getOperaTitle(work))}»` : ''} Оберіть номер зі списку.</p>
      <div class="flex flex-wrap justify-center gap-2">${actions}</div>
    </div>
  `;
}

export function renderChamberLines(work, scene, variant = 'desktop') {
  const desktop = variant === 'desktop';
  let runningWordIndex = 0;
  const presentRoleIds = getPresentRoleIds(scene);
  const roleChoiceIds = getChamberRoleChoiceIds(work, presentRoleIds);
  const showRoleLabels = roleChoiceIds.size > 1;
  const effectiveRoleId = showRoleLabels ? getEffectiveRoleId(scene) : 'all';
  const isRoleMode = showRoleLabels && state.readMode === 'role';

  if (scene && scene.isInstrumental) {
    return `
      <div class="bg-card border border-dashed border-borderline rounded-2xl p-8 text-center space-y-2">
        <div class="text-[11px] font-bold uppercase text-muted tracking-wide">Інструментальний номер</div>
        <div class="font-serif text-lg text-ink">${escapeHTML(getSceneTitleDisplay(scene))}</div>
        <p class="text-sm text-muted">Вокального тексту немає. Номер збережено для наскрізної нумерації партитури.</p>
      </div>
    `;
  }

  if (!scene || !Array.isArray(scene.lines) || scene.lines.length === 0) {
    return `
      <div class="bg-card border border-borderline rounded-2xl p-8 text-center space-y-2">
        <div class="text-sm font-semibold text-ink">У цьому номері немає реплік</div>
        <p class="text-xs text-muted">Файл твору завантажено, але в цьому номері немає жодного рядка.</p>
      </div>
    `;
  }

  const items = markFirstPieceLines(getChamberRenderItems(scene, work, effectiveRoleId, isRoleMode));
  if (!items.length) {
    return `
      <div class="bg-card border border-borderline rounded-2xl p-8 text-center space-y-2">
        <div class="text-sm font-semibold text-ink">Для вибраної партії рядків немає</div>
        <p class="text-sm text-muted">Змініть партію або режим «Усі репліки».</p>
      </div>
    `;
  }

  const plainScene = !sceneHasTranslation(scene);

  const renderChamberLineCard = (item, options = {}) => {
      const line = item.line;
      const lineRoles = line.roles || [];
      const isMyLine = effectiveRoleId === 'all' || lineRoles.includes(effectiveRoleId);
      const lineStartFlatIdx = runningWordIndex;
      runningWordIndex += (line.words || []).length;
      const highlightLine = !isRoleMode && effectiveRoleId !== 'all' && isMyLine;
      const section = options.isPieceFirst ? getLineSection(line) : '';
      const staticWords = Boolean(state.readerMode);
      const wordsHtml = plainScene ? '' : (line.words || []).map((word, wIdx) => {
        const currentFlatIdx = lineStartFlatIdx + wIdx;
        const isSelected = state.activeWordFlatIndex === currentFlatIdx;
        const hasNote = Boolean(word.note && word.note.trim().length > 0);
        const chipClass = `word-chip inline-flex flex-col items-start text-left ${desktop ? 'px-3 py-2.5' : 'px-2 py-1.5'} rounded-xl border ${
          staticWords ? 'word-chip-static border-transparent' : (isSelected ? 'is-selected' : 'bg-transparent border-transparent hover:bg-elevated/70')
        }`;
        const chipInner = `
            <span class="word-original font-serif ${desktop ? 'text-[23px]' : 'text-[19px]'} text-ink font-medium ${hasNote ? 'has-note-underline' : ''} leading-snug">${escapeHTML(word.text)}${renderWordFactMark(word)}</span>
            ${word.literal ? `<span class="word-translation text-xs text-muted mt-1 leading-snug ${desktop ? 'max-w-[220px]' : 'max-w-[170px]'}">${escapeHTML(word.literal)}</span>` : ''}
          `;
        return staticWords
          ? `<span class="${chipClass}">${chipInner}</span>`
          : `<button type="button" data-flat-idx="${currentFlatIdx}" class="${chipClass}">${chipInner}</button>`;
      }).join('');

      const showMeta = !options.inPhrase || options.phraseFirst;
      const roleBadges = showRoleLabels ? lineRoles.map(rId => {
        const role = getRoleMeta(work, rId);
        const isRoleActive = effectiveRoleId === rId;
        return `<span class="px-2 py-0.5 rounded-md text-[10px] font-bold uppercase ${isRoleActive ? 'bg-accentSolid text-accentInk' : 'bg-elevated text-ink border border-borderline'}">${escapeHTML(getRoleName(role))}</span>`;
      }).join('') : '';

      const cardClass = options.inPhrase
        ? `bg-transparent border-b border-borderline/60 last:border-b-0 ${desktop ? 'p-5' : 'p-4'}`
        : `bg-card border ${highlightLine ? 'border-accent/55 shadow-xs' : 'border-borderline'} rounded-2xl ${desktop ? 'p-6' : 'p-4'}`;
      return `
        <section id="line-${escapeHTML(line.id)}" data-line-id="${escapeHTML(line.id)}" data-piece-id="${escapeHTML(getLinePieceBlockKey(line))}" class="${cardClass} ${!isMyLine && !isRoleMode ? 'opacity-45' : ''}">
          <div class="flex items-start gap-4">
            <span class="text-sm font-mono text-muted/75 w-7 shrink-0 text-center ${desktop ? '' : 'pt-1'}">${line.num}</span>
            <div class="flex-1 min-w-0">
              <div class="flex items-center gap-2 flex-wrap ${desktop ? 'mb-2.5' : 'mb-2'}">
                ${showMeta ? roleBadges : ''}
                ${showMeta && section ? `<span class="px-2 py-0.5 rounded-md text-[11px] font-semibold bg-goldSoft text-gold border border-gold/25">${escapeHTML(section)}</span>` : ''}
              </div>
              ${renderStageDirection(line, desktop ? 'text-xs' : 'text-[11px]')}
              ${plainScene
                ? `<p class="line-prose">${renderPlainLineWords(line)}</p>`
                : `<div class="flex flex-wrap items-end gap-x-2 gap-y-3">${wordsHtml}</div>`}
              ${line.meaning ? `<div class="mt-3.5 pt-3.5 border-t border-borderline/75 ${desktop ? 'text-[15px]' : 'text-xs'} text-muted italic">
                <span class="line-translation">«${escapeHTML(line.meaning)}»</span>
              </div>` : ''}
            </div>
          </div>
        </section>
      `;
  };

  const dimContext = isRoleMode && effectiveRoleId !== 'all';
  let out = '';
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item.type === 'line' && item.line.isTempo) {
      out += renderTempoMark(item.line, { dimmed: dimContext });
      continue;
    }
    if (item.type === 'line' && item.line.isStageDirection) {
      out += renderStageDirection(item.line, desktop ? 'text-xs' : 'text-[11px]', { standalone: true, dimmed: dimContext });
      continue;
    }
    const phrase = collectPhraseItems(items, i, it => it.line, it => !!it.line);
    i += phrase.length - 1;
    if (phrase.length === 1) {
      out += renderChamberLineCard(phrase[0], { isPieceFirst: !!phrase[0].isPieceFirst });
    } else {
      out += `<div class="phrase-card rounded-2xl border border-borderline bg-card overflow-hidden">${phrase.map((it, idx) => renderChamberLineCard(it, { inPhrase: true, phraseFirst: idx === 0, isPieceFirst: !!it.isPieceFirst })).join('')}</div>`;
    }
  }
  return `<div class="${desktop ? 'space-y-4 pb-20' : 'space-y-3'}">${out}</div>`;
}

export function formatIpaDisplay(wordData) {
  const ipa = (wordData && wordData.ipa ? String(wordData.ipa).trim() : '');
  if (!ipa) return '—';
  if ((ipa.startsWith('/') && ipa.endsWith('/')) || (ipa.startsWith('[') && ipa.endsWith(']'))) return ipa;
  return `/${ipa}/`;
}

export function getIpaHint(wordData) {
  const source = wordData && wordData.ipaSource;
  if (source === 'rule-la-ecclesiastical') {
    return 'Приблизна rule-based транскрипція для співу (італізована/церковна латина). Не вузький фонетичний запис.';
  }
  if (source === 'glossary-verified') {
    return 'Транскрипція з перевіреного глосарію.';
  }
  return '';
}

export function renderWordFact(wordData, variant = 'desktop') {
  const fact = wordData && wordData.fact ? String(wordData.fact).trim() : '';
  if (!fact) return '';
  const id = `word-fact-${variant}-${Math.random().toString(36).slice(2, 8)}`;
  const isMobile = variant === 'mobile';
  return `
      <div class="word-fact-root">
        <button type="button" data-word-fact-toggle="${id}" aria-expanded="false" aria-controls="${id}" aria-label="Показати контекст слова" title="Контекст слова"
          class="inline-flex items-center gap-1.5 ${isMobile ? 'min-h-[40px] px-3' : 'min-h-[36px] px-2.5'} rounded-full border border-gold/35 bg-goldSoft text-gold text-[11px] font-bold uppercase tracking-wide hover:border-gold/60 active:opacity-70 transition">
          <span aria-hidden="true">✦</span><span>Контекст</span>
        </button>
        <div id="${id}" class="word-fact-panel" aria-hidden="true" inert>
          <div class="word-fact-panel-inner">
            <div class="pt-2">
              <div role="region" aria-label="Контекст слова" class="${isMobile ? 'p-3 text-xs' : 'p-3.5 text-sm'} rounded-xl bg-goldSoft border border-gold/30 text-ink leading-relaxed">
                ${escapeHTML(fact)}
              </div>
            </div>
          </div>
        </div>
      </div>`;
}

export function renderIpaBlock(wordData, variant = 'desktop') {
  const hint = getIpaHint(wordData);
  const id = `ipa-hint-${variant}-${Math.random().toString(36).slice(2, 8)}`;
  const labelClass = variant === 'mobile' ? 'text-[10px] font-bold uppercase text-navy/85' : 'text-[11px] font-bold uppercase text-navy/85';
  const valueClass = variant === 'mobile' ? 'font-mono text-xl font-bold text-navy mt-0.5' : 'font-mono text-2xl font-bold text-navy mt-1';
  const wrapClass = variant === 'mobile' ? 'p-3.5 rounded-xl bg-navySoft border border-navy/20' : 'p-4 rounded-2xl bg-navySoft border border-navy/20';
  const btnSize = variant === 'mobile' ? 'w-5 h-5 text-[10px]' : 'w-5 h-5 text-[11px]';
  const ipaDisplay = formatIpaDisplay(wordData);
  const ipaBlockInner = ipaDisplay === '—' ? '—' : `
          <button type="button" data-copy-value="${escapeHTML(ipaDisplay)}" aria-label="Копіювати IPA" title="Натисніть, щоб скопіювати IPA" class="inline max-w-full text-left rounded-md hover:opacity-80 active:opacity-60 transition">
            <span class="break-words [overflow-wrap:anywhere]">${escapeHTML(ipaDisplay)}</span>
          </button>`;
  return `
      <div class="${wrapClass}">
        <div class="flex items-center gap-2">
          <div class="${labelClass}">IPA${variant === 'mobile' ? '' : ' транскрипція'}</div>
          ${hint ? `
            <span class="relative inline-flex items-center" data-ipa-hint-root>
              <button type="button" data-ipa-hint-toggle="${id}" aria-label="Пояснення IPA" aria-expanded="false" aria-describedby="${id}" title="Пояснення IPA"
                class="${btnSize} inline-flex items-center justify-center rounded-full border border-navy/30 bg-white/70 text-navy font-bold leading-none hover:bg-white transition">!</button>
              <span id="${id}" role="tooltip" class="hidden absolute z-30 left-0 top-full mt-1 w-64 max-w-[min(16rem,70vw)] p-2 rounded-lg bg-paper border border-borderline shadow-sm text-[11px] leading-snug text-ink font-normal normal-case tracking-normal">
                ${escapeHTML(hint)}
              </span>
            </span>
          ` : ''}
        </div>
        <div class="${valueClass}">${ipaBlockInner}</div>
      </div>`;
}

export function renderChamberReader(work, scene, variant = 'desktop') {
  const desktop = variant === 'desktop';
  const numbers = getChamberNumbers(work);
  const selection = getChamberSelectionIds(work.id);
  const nav = getChamberNavigation(work);
  const activeId = getActiveSceneId();
  const navIndex = nav.findIndex(item => item.id === activeId);
  const isSelected = scene && selection.has(scene.id);
  const number = scene ? getSceneNumber(scene) : '';
  const key = scene ? getChamberKey(scene) : '';
  const selectionMode = getEffectiveChamberView() === 'selection';
  const presentRoleIds = getPresentRoleIds(scene);
  const roleChoiceIds = getChamberRoleChoiceIds(work, presentRoleIds);
  const showRoleControls = roleChoiceIds.size > 1;
  const effectiveRoleId = showRoleControls ? getEffectiveRoleId(scene) : 'all';
  const isRoleMode = showRoleControls && state.readMode === 'role';
  const visibleLineCount = getChamberRenderItems(scene, work, effectiveRoleId, isRoleMode).length;

  if (!numbers.length) {
    return renderChamberEmptyReader(work, 'У творі ще немає номерів');
  }

  const emptyActions = `
    ${selectionMode
      ? '<button type="button" data-chamber-view="numbers" class="min-h-[44px] px-4 rounded-xl bg-ink text-paper text-xs font-semibold">До номерів</button>'
      : ''}
  `;

  const inNav = scene && nav.some(item => item.id === scene.id);
  if (!scene || !scene.id || !inNav) {
    return renderChamberEmptyReader(work, selectionMode ? 'Немає вибраних номерів' : 'Оберіть номер', emptyActions);
  }

  const hasPrev = navIndex > 0;
  const hasNext = navIndex >= 0 && navIndex < nav.length - 1;
  const positionLabel = navIndex >= 0
    ? `<span class="inline-flex items-baseline justify-center gap-1 min-w-[3.25rem] px-1 select-none tabular-nums">
        <span aria-hidden="true" class="text-[15px] font-semibold leading-none text-ink">${navIndex + 1}</span>
        <span aria-hidden="true" class="text-xs font-medium leading-none text-muted">/ ${nav.length}</span>
        <span class="sr-only">Номер ${navIndex + 1} з ${nav.length}</span>
      </span>`
    : '';

  return `
    <div class="${desktop ? 'w-full max-w-[900px] space-y-5' : 'space-y-4'}">
      <div class="bg-card border border-borderline rounded-2xl ${desktop ? 'p-6' : 'p-4'} space-y-4">
        <div>
          <div class="flex items-center gap-1.5 flex-wrap text-[11px] text-muted">
            <span class="font-bold uppercase tracking-wide">${escapeHTML(getOperaComposer(work))}</span>
            <span aria-hidden="true">·</span>
            <span class="font-medium">${escapeHTML(getChamberTypeLabel(work))}</span>
            ${work.catalogNumber ? `<span aria-hidden="true">·</span><span class="font-medium">${escapeHTML(work.catalogNumber)}</span>` : ''}
          </div>
          <h2 class="font-serif ${desktop ? 'text-2xl' : 'text-xl'} font-semibold text-ink mt-1.5">${escapeHTML(getOperaTitle(work))}</h2>
          ${getOperaSubtitle(work) ? `<div class="font-serif italic text-xs text-muted mt-0.5">${escapeHTML(getOperaSubtitle(work))}</div>` : ''}
          <div class="pt-3 mt-3 border-t border-borderline">
            <div class="text-[13px] font-semibold text-ink/80 tabular-nums">${escapeHTML(number)}${key ? ` · ${escapeHTML(key)}` : ''}${scene.tempoNote ? ` · ${escapeHTML(scene.tempoNote)}` : ''}<span class="ml-1 text-[11px] font-normal text-muted">· ${visibleLineCount} ${pluralUk(visibleLineCount, 'рядок', 'рядки', 'рядків')}</span></div>
            <div id="chamber-scene-title" tabindex="-1" class="font-serif text-xl font-semibold text-ink mt-1 outline-none">${escapeHTML(getSceneTitleDisplay(scene))}</div>
            ${scene.duration ? `<div class="text-[11px] text-muted mt-1">${escapeHTML(scene.duration)}</div>` : ''}
          </div>
        </div>

        <div class="flex flex-wrap items-center gap-2">
          <button type="button" data-chamber-nav="-1" ${hasPrev ? '' : 'disabled'} class="min-h-[44px] px-3 rounded-xl border border-borderline text-xs font-semibold ${hasPrev ? 'bg-card text-ink hover:border-accent/40' : 'bg-elevated text-muted cursor-not-allowed'}">← Попередній</button>
          ${positionLabel}
          <button type="button" data-chamber-nav="1" ${hasNext ? '' : 'disabled'} class="min-h-[44px] px-3 rounded-xl border border-borderline text-xs font-semibold ${hasNext ? 'bg-card text-ink hover:border-accent/40' : 'bg-elevated text-muted cursor-not-allowed'}">Наступний →</button>
          <span class="flex-1"></span>
          ${!isSelected ? `
            <button type="button" data-chamber-toggle-select="${escapeHTML(scene.id)}" aria-pressed="false"
              class="inline-flex items-center justify-center gap-1.5 min-h-[44px] px-3 rounded-xl text-xs font-semibold border transition bg-card text-ink border-borderline hover:border-accent/50">
              ${renderLocalIcon('plus', 'w-4 h-4')}<span>До вибраних</span>
            </button>
          ` : ''}
        </div>

        ${showRoleControls ? `
          <div class="pt-3 border-t border-borderline space-y-3">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <div class="flex flex-wrap items-center gap-2">
                ${desktop ? renderReadingModeSwitcher() : ''}
              </div>
              ${!isRoleMode && effectiveRoleId !== 'all' ? `
                <button type="button" id="toggle-dim-roles" class="min-h-[44px] px-3 py-1.5 rounded-lg border border-borderline bg-elevated text-xs font-medium text-ink">
                  ${state.dimOtherRoles ? 'Інші партії: приглушені' : 'Інші партії: приховані'}
                </button>
              ` : ''}
            </div>
            <div class="flex flex-wrap items-center gap-2">
              <span class="text-xs font-semibold text-muted mr-1">${isRoleMode ? 'Партія:' : 'Фільтр партії:'}</span>
              ${presentRoleIds.map(roleId => {
                const role = getRoleMeta(work, roleId);
                const isActive = effectiveRoleId === role.id;
                return `
                  <button type="button" data-select-role="${escapeHTML(role.id)}" title="${escapeHTML(getRoleVoice(role) || '')}" class="min-h-[44px] px-3 py-1.5 rounded-lg text-xs font-semibold border transition ${
                    isActive ? 'bg-accentSolid text-accentInk border-accent shadow-2xs' : 'bg-card text-ink border-borderline hover:border-accent/50'
                  }">${escapeHTML(getRoleName(role))}</button>
                `;
              }).join('')}
              ${effectiveRoleId !== 'all' ? `<button type="button" data-chamber-select-role-to-picks="${escapeHTML(effectiveRoleId)}" class="ml-auto min-h-[44px] px-3 rounded-lg bg-navySoft border border-navy/20 text-navy text-[11px] font-semibold hover:opacity-90 transition">До вибраних: ${escapeHTML(getRoleName(getRoleMeta(work, effectiveRoleId)))}</button>` : ''}
            </div>
          </div>
        ` : ''}
      </div>

      ${(() => {
        const dataState = getReaderActState(work);
        if (dataState.kind === 'loading') return renderReaderSkeleton(variant);
        if (dataState.kind === 'error') return renderActLoadErrorCard(work, dataState, variant);
        return renderChamberLines(work, scene, variant);
      })()}
    </div>
  `;
}

export function renderDesktopChamberStudio() {
  const work = getSelectedOpera();
  if (!work) {
    return `<div class="min-h-screen">${renderDesktopHeader()}<main class="p-10 text-center text-sm text-muted">Камерних творів ще немає.</main></div>`;
  }
  const scene = getSelectedScene();
  // Лише перехід із полиці «Мої модулі» звужує сайдбар до локальних творів.
  // Зі звичайного каталогу локальний твір відкривається серед усіх інших.
  const localMode = state.returnToLocal;
  const numbers = getChamberNumbers(work);
  const selection = getChamberSelectionIds(work.id);
  const hasSelection = selection.size > 0;
  const chamberView = getEffectiveChamberView();
  const list = getChamberDisplayNumbers(work);

  return `<div class="min-h-screen">
    ${renderDesktopHeader({ reading: true })}

    <div class="desktop-workspace flex-1 grid grid-cols-[300px_minmax(0,1fr)] min-[1536px]:grid-cols-[340px_minmax(0,1fr)] items-start" data-inspector="${state.activeWordFlatIndex === null ? 'closed' : 'open'}" ${workspacePanelAttrs()}>
      <aside id="desktop-scenes-sidebar" class="desktop-scenes-sidebar sticky top-0 h-[100dvh] border-r border-borderline bg-paper/70" ${hiddenPanelAttrs(!state.panels.scenes)}>
        <div class="desktop-sidebar-inner desktop-scroll p-4 space-y-4" data-preserve-scroll="chamber-list">
        <button type="button" data-chamber-back-catalog class="w-full min-h-[44px] px-3 rounded-xl bg-card border border-borderline text-xs font-semibold text-ink text-left hover:bg-elevated transition">${localMode ? '← Моя бібліотека' : '← Камерний вокал'}</button>
        <div class="relative bg-card border border-borderline rounded-2xl p-4">
          <div class="${work.local ? '' : 'pr-12'}">
            <div class="flex items-center gap-1.5 flex-wrap text-[11px] text-muted">
              <span class="font-bold uppercase tracking-wide">${escapeHTML(getOperaComposer(work))}</span>
              <span aria-hidden="true">·</span>
              <span class="font-medium">${escapeHTML(getChamberTypeLabel(work))}</span>
              ${work.catalogNumber ? `<span aria-hidden="true">·</span><span class="font-medium">${escapeHTML(work.catalogNumber)}</span>` : ''}
            </div>
            <div class="font-serif text-xl font-semibold text-ink mt-1.5 leading-tight">${escapeHTML(getOperaTitle(work))}</div>
            ${getOperaSubtitle(work) ? `<div class="font-serif italic text-xs text-muted mt-1">${escapeHTML(getOperaSubtitle(work))}</div>` : ''}
          </div>
          ${renderWorkMenu(work, 'card')}
        </div>

        ${hasSelection ? `
          <div class="grid grid-cols-2 gap-1 p-0.5 rounded-lg bg-elevated border border-borderline" role="group" aria-label="Режим перегляду номерів">
            <button type="button" data-chamber-view="numbers" aria-pressed="${chamberView !== 'selection'}" title="Перемикання (Shift + ←/→)" class="min-w-0 min-h-[44px] px-2 py-1.5 rounded-md text-[11px] leading-tight font-semibold transition ${
              chamberView !== 'selection' ? 'bg-card text-ink shadow-xs' : 'text-muted hover:text-ink'
            }">Номери</button>
            <button type="button" data-chamber-view="selection" aria-pressed="${chamberView === 'selection'}" title="Перемикання (Shift + ←/→)" class="min-w-0 min-h-[44px] px-2 py-1.5 rounded-md text-[11px] leading-tight font-semibold transition ${
              chamberView === 'selection' ? 'bg-card text-ink shadow-xs' : 'text-muted hover:text-ink'
            }">Вибрані номери (${selection.size})</button>
          </div>
        ` : ''}

        <div class="px-1">
          <span class="text-[11px] text-muted">
            ${chamberView === 'selection'
              ? `Вибрано ${selection.size} з ${numbers.length}`
              : `${numbers.length} ${pluralUk(numbers.length, 'номер', 'номери', 'номерів')}`}
          </span>
        </div>

        <div class="space-y-1.5">
          ${list.length === 0 ? `
            <div class="bg-card border border-borderline rounded-2xl p-5 text-center space-y-2">
              <div class="text-sm font-semibold text-ink">${chamberView === 'selection' ? 'Немає вибраних номерів' : 'Немає номерів'}</div>
              ${chamberView === 'selection' ? '<button type="button" data-chamber-view="numbers" class="min-h-[44px] px-3 rounded-xl bg-ink text-paper text-xs font-semibold">До номерів</button>' : ''}
            </div>
          ` : list.map(item => renderChamberNumberRow(work, item, { selection, variant: 'desktop' })).join('')}
        </div>

        ${chamberView === 'selection' && hasSelection ? `
          <div class="flex gap-2">
            <button type="button" data-chamber-view="numbers" class="flex-1 min-h-[44px] px-3 rounded-xl bg-card border border-borderline text-[11px] font-semibold text-muted hover:text-ink">До номерів</button>
            <button type="button" data-chamber-reset-selection class="flex-1 min-h-[44px] px-3 rounded-xl bg-card border border-borderline text-[11px] font-semibold text-muted hover:text-ink">Очистити вибрані</button>
          </div>
        ` : ''}
        </div>
      </aside>

      <main id="desktop-reader" class="min-w-0 w-full px-6 py-7 flex flex-col items-center">
        ${renderChamberContextStrip(work, scene)}
        ${renderChamberReader(work, scene, 'desktop')}
      </main>

      <aside id="desktop-word-inspector-root" aria-hidden="${state.activeWordFlatIndex === null ? 'true' : 'false'}"
        class="${state.activeWordFlatIndex === null ? 'hidden' : ''} sticky top-0 h-[100dvh] overflow-hidden p-3">
        <div id="desktop-word-inspector" class="max-h-full overflow-y-auto desktop-scroll rounded-2xl border border-borderline bg-card p-4 shadow-[var(--shadow-card)]">
          ${renderDesktopWordInspector(scene)}
        </div>
      </aside>
    </div>
  </div>`;
}

export function renderDesktopStudio() {
  const opera = getSelectedOpera();
  const scene = getSelectedScene();
  const localMode = state.returnToLocal;

  let runningWordIndex = 0;
  const presentRoleIds = getPresentRoleIds(scene);
  const effectiveRoleId = getEffectiveRoleId(scene);
  const isRoleMode = state.readMode === 'role';
  const visibleLineCount = (scene.lines || []).filter(line => {
    if (!isRoleMode || effectiveRoleId === 'all') return true;
    return (line.roles || []).includes(effectiveRoleId);
  }).length;

  return `<div class="min-h-screen">
    ${renderDesktopHeader({ reading: true })}

    <div class="desktop-workspace flex-1 grid grid-cols-[300px_minmax(0,1fr)] min-[1536px]:grid-cols-[340px_minmax(0,1fr)] items-start" data-inspector="${state.activeWordFlatIndex === null ? 'closed' : 'open'}" ${workspacePanelAttrs()}>
      <aside id="desktop-scenes-sidebar" class="desktop-scenes-sidebar sticky top-0 h-[100dvh] border-r border-borderline bg-paper/70" ${hiddenPanelAttrs(!state.panels.scenes)}>
        <div class="desktop-sidebar-inner desktop-scroll p-4 space-y-4" data-preserve-scroll="chamber-list">
        <button type="button" id="desktop-back-to-catalog" class="w-full min-h-[44px] px-3 rounded-xl bg-card border border-borderline text-xs font-semibold text-ink text-left hover:bg-elevated transition">${localMode ? '← Моя бібліотека' : '← Каталог опер'}</button>
        <div class="relative bg-card border border-borderline rounded-2xl p-4">
          <div class="${opera.local ? '' : 'pr-12'}">
            <div class="flex items-center gap-2 flex-wrap">
              <span class="text-[11px] font-bold uppercase text-accent">${escapeHTML(getOperaComposer(opera))}</span>
              <span class="text-[11px] px-2 py-0.5 rounded bg-navySoft text-navy font-semibold">${escapeHTML(getOperaLanguage(opera))}</span>
              ${opera.catalogNumber ? `<span class="text-[11px] px-2 py-0.5 rounded bg-goldSoft text-gold border border-gold/25 font-semibold">${escapeHTML(opera.catalogNumber)}</span>` : ''}
            </div>
            <div class="font-serif text-xl font-semibold text-ink mt-1.5 leading-tight">${escapeHTML(getOperaTitle(opera))}</div>
            ${getOperaSubtitle(opera) ? `<div class="font-serif italic text-xs text-muted mt-1">${escapeHTML(getOperaSubtitle(opera))}</div>` : ''}
          </div>
          ${renderWorkMenu(opera, 'card')}
        </div>

        <div class="flex items-center justify-between gap-2 px-1">
          <span class="text-[11px] font-bold uppercase text-muted">Порядок сцен</span>
          ${renderSceneSortSwitcher()}
        </div>
        <div class="px-1 text-[10px] text-muted">
          ${state.sceneSort === 'number' ? 'Номери по порядку; речитативи й твори окремо' : 'Сцени в порядку лібрето'}
        </div>

        <div class="space-y-2">
          ${(opera.acts || []).map((act, actIndex) => {
            const key = `${opera.id}:${act.actIndex}`;
            const expanded = isActExpanded(opera, act, actIndex);
            const sceneCount = (act.scenes || []).length;
            const actInfo = getActLoadInfo(opera, act);
            const actCountLabel = getActCountLabel(opera, act);
            return `
              <section class="bg-card border border-borderline rounded-xl overflow-hidden">
                <button type="button" data-toggle-act="${escapeHTML(key)}" aria-expanded="${expanded ? 'true' : 'false'}"
                  class="w-full flex items-center justify-between gap-2 px-3 py-2.5 text-left hover:bg-elevated/60 transition">
                  <div class="min-w-0">
                    <div class="text-[11px] font-bold uppercase text-navy leading-tight truncate">${escapeHTML(getActTitle(act))}</div>
                    <div class="text-[10px] text-muted mt-0.5">${actCountLabel}</div>
                  </div>
                  <span class="shrink-0 w-6 h-6 rounded-md bg-elevated border border-borderline text-muted flex items-center justify-center text-xs" aria-hidden="true">${expanded ? '▾' : '▸'}</span>
                </button>
                ${expanded ? `
                  <div class="px-2 pb-2 pt-1 border-t border-borderline/70 space-y-1.5">
                    ${sceneCount === 0 ? `
                      <div class="px-2 py-1.5 text-xs text-muted italic">Поки немає доданих сцен</div>
                    ` : state.sceneSort === 'number' && actInfo.status !== 'loaded' ? (
                      actInfo.status === 'error'
                        ? renderActListErrorRow(opera, actInfo, 'desktop')
                        : renderActListLoadingRow('desktop')
                    ) : renderSceneBlockList(act.scenes || [], {
                      variant: 'desktop',
                      operaId: opera.id,
                      activeSceneId: scene.id,
                      actKey: `${opera.id}:${act.actIndex}`,
                      actData: loadedActsCache.get(act.file)
                    })}
                  </div>
                ` : ''}
              </section>
            `;
          }).join('')}
        </div>
        </div>
      </aside>

      <main id="desktop-reader" class="min-w-0 w-full px-6 py-7 flex flex-col items-center">
        ${renderOperaContextStrip(opera, scene)}
        <div class="w-full max-w-[900px] space-y-5">
          <div class="flex flex-wrap items-center justify-between gap-3">
            <div class="flex flex-wrap items-center gap-2">
              ${renderReadingModeSwitcher()}
              ${renderOperaPieceFilterSwitcher()}
            </div>
            <span class="text-[11px] text-muted">${isRoleMode && effectiveRoleId !== 'all' ? `Партія «${escapeHTML(getRoleName(getRoleMeta(opera, effectiveRoleId)))}»: ${visibleLineCount}` : 'Усі репліки в порядку лібрето'}</span>
          </div>

          <div class="bg-card border border-borderline rounded-2xl p-6 space-y-4">
            <div>
              <div class="text-xs font-semibold text-accent flex items-center gap-1.5 flex-wrap">
                <span>${escapeHTML(getOperaTitle(opera))}</span>
                ${opera.catalogNumber ? `<span class="text-gold">· ${escapeHTML(opera.catalogNumber)}</span>` : ''}
                <span>· ${escapeHTML(scene.actMeta ? getActTitle(scene.actMeta) : pickLabel(scene, 'actTitle', 'actTitleOriginal'))}</span>
                <span>· ${escapeHTML(getSceneNumber(scene))}</span>
                ${state.pieceView && state.pieceView.sceneId === scene.id ? `<span>· ${escapeHTML(state.pieceView.kindLabel || 'Номер')}</span>` : ''}
              </div>
              <h2 class="font-serif text-2xl font-semibold text-ink mt-1.5">${escapeHTML(state.pieceView && state.pieceView.sceneId === scene.id ? (state.pieceView.title || getSceneTitleDisplay(scene)) : getSceneTitleDisplay(scene))}</h2>
              ${state.pieceView && state.pieceView.sceneId === scene.id && state.pieceView.form && normalizeSearch(state.pieceView.form) !== normalizeSearch(state.pieceView.title || '') ? `<p class="text-xs text-muted mt-1">${escapeHTML(state.pieceView.form)}</p>` : ''}
              ${!(state.pieceView && state.pieceView.sceneId === scene.id) && getSceneSetting(scene) ? `<p class="text-xs text-muted mt-1.5 italic">${escapeHTML(getSceneSetting(scene))}</p>` : ''}
              ${!(state.pieceView && state.pieceView.sceneId === scene.id) && scene.tempoNote ? `<p class="text-[11px] font-mono text-navy mt-1">${escapeHTML(scene.tempoNote)}</p>` : ''}
              ${state.pieceView && state.pieceView.sceneId === scene.id ? `
                <div class="mt-3"><button type="button" id="desktop-clear-piece-view" class="min-h-[34px] px-3 rounded-xl bg-elevated border border-borderline text-xs font-semibold text-ink hover:bg-card transition">Показати всю сцену</button></div>
              ` : ''}
              ${getSceneArias(scene).length ? `
                <div class="flex flex-wrap gap-2 mt-3">
                  ${getSceneArias(scene).map(aria => `
                    <button type="button" data-play-aria="${escapeHTML(aria.id)}" aria-pressed="false" aria-label="Прослухати арію" class="min-h-[36px] px-3 rounded-xl bg-navySoft border border-navy/25 text-navy text-xs font-semibold flex items-center gap-1.5 hover:opacity-90 transition">
                      <span aria-hidden="true">🔊</span><span>${escapeHTML(pickLabel(aria, 'label', 'labelOriginal'))}: ${escapeHTML(aria.title)}</span>
                    </button>
                  `).join('')}
                </div>
              ` : ''}
            </div>

            <div class="pt-3.5 border-t border-borderline flex flex-wrap items-center justify-between gap-3">
              <div class="flex items-center gap-1.5 flex-wrap">
                <span class="text-xs font-semibold text-muted mr-1">${isRoleMode ? 'Партія:' : 'Моя партія:'}</span>
                ${presentRoleIds.map(roleId => {
                  const role = getRoleMeta(opera, roleId);
                  const isActive = effectiveRoleId === role.id;
                  return `
                    <button type="button" data-select-role="${role.id}" title="${escapeHTML(getRoleVoice(role) || '')}" class="px-3 py-1.5 rounded-lg text-xs font-semibold border transition ${
                      isActive ? 'bg-accentSolid text-accentInk border-accent shadow-2xs' : 'bg-card text-ink border-borderline hover:border-accent/50'
                    }">${escapeHTML(getRoleName(role))}</button>
                  `;
                }).join('')}
              </div>
              ${!isRoleMode && effectiveRoleId !== 'all' ? `
                <button type="button" id="toggle-dim-roles" class="min-h-[44px] px-3 py-1.5 rounded-lg border border-borderline bg-elevated text-xs font-medium text-ink">
                  ${state.dimOtherRoles ? 'Інші партії: приглушені' : 'Інші партії: приховані'}
                </button>
              ` : ''}
            </div>
          </div>

          <div class="space-y-4 pb-20">
            ${(() => {
              const dataState = getReaderActState(opera);
              if (dataState.kind === 'loading') return renderReaderSkeleton('desktop');
              if (dataState.kind === 'error') return renderActLoadErrorCard(opera, dataState, 'desktop');
              if ((scene.lines || []).length === 0) {
                if (state.pieceView && state.pieceView.sceneId === scene.id) return renderEmptyNumberCard('desktop');
                return `
                <div class="bg-card border border-borderline rounded-2xl p-8 text-center space-y-2">
                  <div class="text-sm font-semibold text-ink">У цій сцені немає реплік</div>
                  <p class="text-xs text-muted">Файл дії завантажено, але в ньому немає жодного рядка.</p>
                </div>
              `;
              }
              const plainScene = !sceneHasTranslation(scene);
              const renderOperaLineCard = (line, options = {}) => {
                const lineRoles = line.roles || [];
                const isMyLine = effectiveRoleId === 'all' || lineRoles.includes(effectiveRoleId);
                const lineStartFlatIdx = runningWordIndex;
                runningWordIndex += (line.words || []).length;
                const highlightLine = !isRoleMode && effectiveRoleId !== 'all' && isMyLine;
                const wordsHtml = plainScene ? '' : (line.words || []).map((word, wIdx) => {
                  const currentFlatIdx = lineStartFlatIdx + wIdx;
                  const isSelected = state.activeWordFlatIndex === currentFlatIdx;
                  const hasNote = Boolean(word.note && word.note.trim().length > 0);
                  return `
                    <button type="button" data-flat-idx="${currentFlatIdx}" class="word-chip inline-flex flex-col items-start text-left px-3 py-2.5 rounded-xl border ${
                      isSelected ? 'is-selected' : 'bg-transparent border-transparent hover:bg-elevated/70'
                    }">
                      <span class="word-original font-serif text-[23px] text-ink font-medium ${hasNote ? 'has-note-underline' : ''}">${escapeHTML(word.text)}${renderWordFactMark(word)}</span>
                      ${word.literal ? `<span class="word-translation text-xs text-muted mt-1 leading-snug max-w-[220px]">${escapeHTML(word.literal)}</span>` : ''}
                    </button>
                  `;
                }).join('');

                const formBadgeText = options.isPieceFirst ? getLineSection(line) : '';
                const showMeta = !options.inPhrase || options.phraseFirst;
                const revealed = !!options.revealed;
                const sectionClass = options.inPhrase
                  ? `bg-transparent border-b border-borderline/60 last:border-b-0 p-5 transition-colors ${!isMyLine && !isRoleMode ? 'opacity-55' : ''} ${highlightLine ? 'bg-accentSoft/20' : ''}`
                  : revealed
                    ? `bg-transparent p-5 transition-colors ${!isMyLine && !isRoleMode ? 'opacity-55' : ''} ${highlightLine ? 'bg-accentSoft/20' : ''}`
                    : `bg-card border ${highlightLine ? 'border-accent/55' : 'border-borderline'} rounded-2xl p-6 transition-shadow ${!isMyLine && !isRoleMode ? 'opacity-45' : ''}`;

                return `
                  <section id="line-${escapeHTML(line.id)}" data-line-id="${escapeHTML(line.id)}" data-piece-id="${escapeHTML(getLinePieceBlockKey(line))}" class="${sectionClass}">
                    <div class="flex items-center gap-4">
                      <span class="text-sm font-mono ${revealed ? 'text-gold/70' : 'text-muted/75'} w-7 shrink-0 text-center">${line.num}</span>

                      <div class="flex-1 min-w-0">
                        <div class="flex items-center gap-2 flex-wrap mb-2.5">
                          ${showMeta ? `
                            ${lineRoles.map(rId => {
                              const role = getRoleMeta(opera, rId);
                              const isRoleActive = effectiveRoleId === rId;
                              return `
                                <span title="${escapeHTML(getRoleVoice(role) || '')}" class="px-2.5 py-0.5 rounded-md text-[11px] font-bold uppercase ${
                                  isRoleActive ? 'bg-accentSolid text-accentInk' : 'bg-elevated text-ink border border-borderline'
                                }">${escapeHTML(getRoleName(role))}</span>
                              `;
                            }).join(' ')}
                            ${formBadgeText ? `
                              <span class="px-2 py-0.5 rounded-md text-[11px] font-semibold bg-goldSoft text-gold border border-gold/25">
                                ${escapeHTML(formBadgeText)}
                              </span>
                            ` : ''}
                          ` : ''}
                        </div>
                        ${renderStageDirection(line, 'text-xs')}

                        ${plainScene
                          ? `<p class="line-prose">${renderPlainLineWords(line)}</p>`
                          : `<div class="flex flex-wrap items-end gap-x-2 gap-y-3">${wordsHtml}</div>`}
                        ${line.meaning ? `<div class="mt-3.5 pt-3.5 border-t ${revealed ? 'border-gold/20' : 'border-borderline/75'} text-[15px] text-muted italic">
                          <span class="line-translation">«${escapeHTML(line.meaning)}»</span>
                        </div>` : ''}
                      </div>
                    </div>
                  </section>
                `;
              };

              const activePiece = (state.pieceView && state.pieceView.sceneId === scene.id) ? state.pieceView : null;
              if (activePiece && !pieceHasLines(scene, activePiece.pieceId)) return renderEmptyNumberCard('desktop');
              const items = markFirstPieceLines(buildOperaRenderItems(scene, opera, effectiveRoleId, isRoleMode, { pieceId: activePiece ? activePiece.pieceId : '' }));
              const dimContext = isRoleMode && effectiveRoleId !== 'all';
              let out = '';
              for (let i = 0; i < items.length; i++) {
                const item = items[i];
                if (item.type === 'line' && item.line.isTempo) {
                  out += renderTempoMark(item.line, { dimmed: dimContext });
                  continue;
                }
                if (item.type === 'line' && item.line.isStageDirection) {
                  out += renderStageDirection(item.line, 'text-xs', { standalone: true, dimmed: dimContext });
                  continue;
                }
                if (item.type === 'hidden-block') {
                  if (!item.expanded) {
                    out += `
                      <button type="button" data-toggle-hidden-block="${escapeHTML(item.key)}" aria-expanded="false"
                        class="w-full flex items-center gap-3 px-4 py-3 rounded-xl border border-dashed border-borderline bg-elevated/40 text-muted hover:text-ink hover:border-gold/40 transition">
                        <span class="flex-1 text-center font-serif italic text-sm tracking-wide">${escapeHTML(item.label)}</span>
                        <span class="text-[11px] font-semibold shrink-0">Відкрити</span>
                      </button>
                    `;
                    continue;
                  }
                  out += `
                    <div class="rounded-2xl border border-gold/35 bg-card shadow-xs overflow-hidden">
                      <button type="button" data-toggle-hidden-block="${escapeHTML(item.key)}" aria-expanded="true"
                        class="w-full flex items-center gap-3 px-4 py-3 bg-goldSoft/45 text-ink hover:bg-goldSoft/65 transition">
                        <span class="flex-1 text-center font-serif italic text-sm tracking-wide">${escapeHTML(item.label)}</span>
                        <span class="text-[11px] font-semibold shrink-0 text-gold">Сховати</span>
                      </button>
                      <div class="border-t border-gold/20 bg-paper/25">`;
                  while (i + 1 < items.length && items[i + 1].type === 'line' && items[i + 1].isHiddenRevealed) {
                    out += renderOperaLineCard(items[i + 1].line, { revealed: true, isPieceFirst: !!items[i + 1].isPieceFirst });
                    i++;
                  }
                  out += `</div></div>`;
                  continue;
                }
                const phrase = collectPhraseItems(items, i);
                i += phrase.length - 1;
                if (phrase.length === 1) {
                  out += renderOperaLineCard(phrase[0].line, { revealed: !!phrase[0].isHiddenRevealed, isPieceFirst: !!phrase[0].isPieceFirst });
                } else {
                  out += `<div class="phrase-card rounded-2xl border border-borderline bg-card overflow-hidden">${phrase.map((it, idx) => renderOperaLineCard(it.line, { inPhrase: true, phraseFirst: idx === 0, isPieceFirst: !!it.isPieceFirst })).join('')}</div>`;
                }
              }
              return out;
            })()}
          </div>
          ${renderSceneNavButtons(opera, scene, 'desktop')}
        </div>
      </main>

      <aside id="desktop-word-inspector-root" aria-hidden="${state.activeWordFlatIndex === null ? 'true' : 'false'}"
        class="${state.activeWordFlatIndex === null ? 'hidden' : ''} sticky top-0 h-[100dvh] overflow-hidden p-3">
        <div id="desktop-word-inspector" class="max-h-full overflow-y-auto desktop-scroll rounded-2xl border border-borderline bg-card p-4 shadow-[var(--shadow-card)]">
          ${renderDesktopWordInspector(scene)}
        </div>
      </aside>
    </div>
  </div>`;
}

export function renderDesktopWorkspace() {
  if (state.screen === 'catalog') {
    if (state.catalogSection === 'chamber') return renderDesktopChamberCatalog();
    if (state.catalogSection === 'arias') return renderDesktopAriasCatalog();
    if (state.catalogSection === 'local') return renderDesktopLocalCatalog();
    return renderDesktopCatalog();
  }
  return state.catalogSection === 'chamber' ? renderDesktopChamberStudio() : renderDesktopStudio();
}

export function renderDesktopWordInspector(scene) {
  const opera = getSelectedOpera();
  const flatWords = getFlattenedSceneWords(scene);
  const idx = state.activeWordFlatIndex;

  if (idx === null || idx < 0 || idx >= flatWords.length) {
    return `
      <div class="p-2 text-center">
        <div class="w-12 h-12 rounded-2xl bg-accentSoft text-accent font-serif text-2xl font-bold flex items-center justify-center mx-auto">Aa</div>
        <h4 class="text-base font-bold text-ink mt-3.5">Оберіть слово у тексті</h4>
        <p class="text-sm text-muted mt-2">Натисніть на будь-яке слово, щоб побачити IPA, переклад, словникову форму та примітки.</p>
      </div>
    `;
  }

  const wordData = flatWords[idx];
  const hasPrev = idx > 0;
  const hasNext = idx < flatWords.length - 1;
  const speakerNames = (wordData.lineRoles || []).map(rId => getRoleName(getRoleMeta(opera, rId))).join(', ');

  return `
    <div class="space-y-5">
      <div class="flex items-center justify-between pb-3.5 border-b border-borderline">
        <h3 class="text-xs font-bold uppercase text-muted">Картка слова (${idx + 1}/${flatWords.length})</h3>
        <button id="desktop-clear-word" class="px-3 py-1 rounded-lg bg-elevated border border-borderline text-xs text-muted hover:text-ink">Закрити</button>
      </div>
      <div>
        <div class="flex items-center gap-2 flex-wrap">
          <span class="px-2.5 py-1 rounded-md bg-accentSoft text-accent text-xs font-semibold">${escapeHTML(wordData.pos || 'слово')}</span>
          ${speakerNames ? `<span class="text-xs font-semibold text-navy">${escapeHTML(speakerNames)}</span>` : ''}
        </div>
        <div class="flex flex-wrap items-start justify-between gap-3 mt-2">
          <div class="min-w-0 max-w-full">
            <h2 class="font-serif text-4xl font-semibold text-ink break-words">
              <button type="button" data-copy-value="${escapeHTML(wordData.text)}" aria-label="Копіювати слово: ${escapeHTML(wordData.text)}" title="Натисніть, щоб скопіювати слово" class="inline text-left rounded-md hover:text-accent active:opacity-60 transition-colors">${escapeHTML(wordData.text)}</button>
            </h2>
          </div>
          <button type="button" data-pronounce-word="${escapeHTML(wordData.text)}" aria-pressed="false" aria-label="Прослухати вимову" class="shrink-0 min-h-[40px] px-3 rounded-xl bg-navy text-paper text-xs font-semibold flex items-center gap-1.5 hover:opacity-90 transition">
            <span aria-hidden="true">🔊</span><span>Вимова</span>
          </button>
        </div>
      </div>
${renderIpaBlock(wordData, 'desktop')}
${renderWordFact(wordData, 'desktop')}
      <div class="p-3.5 rounded-xl bg-paper border border-borderline">
        <div class="flex items-start justify-between gap-2">
          <div class="min-w-0">
            <div class="text-xs text-muted">Дослівний переклад</div>
            <div class="text-base font-semibold text-ink mt-0.5">${escapeHTML(wordData.literal || '—')}</div>
          </div>
          ${wordData.literal ? `<button type="button" data-copy-value="${escapeHTML(wordData.literal)}" aria-label="Копіювати переклад слова" title="Копіювати переклад слова" class="shrink-0 mt-0.5 px-1.5 py-0.5 rounded-md text-[11px] text-muted/70 hover:text-ink hover:bg-elevated transition">⧉</button>` : ''}
        </div>
      </div>
      <div class="p-3.5 rounded-xl bg-paper border border-borderline">
        <div class="text-xs text-muted">Початкова форма</div>
        <button type="button" data-copy-value="${escapeHTML(wordData.base || wordData.text)}" aria-label="Копіювати початкову форму: ${escapeHTML(wordData.base || wordData.text)}" title="Натисніть, щоб скопіювати початкову форму" class="mt-0.5 block max-w-full text-left rounded-md hover:text-accent active:opacity-60 transition-colors">
          <span class="font-serif italic text-base text-ink break-words [overflow-wrap:anywhere]">${escapeHTML(wordData.base || wordData.text)}</span>
        </button>
      </div>
      <div class="p-4 rounded-2xl bg-goldSoft border border-gold/25">
        <div class="text-xs font-bold uppercase text-gold mb-1">Примітка</div>
        <p class="text-sm text-ink">${wordData.note ? escapeHTML(wordData.note) : 'Стандартна словникова форма.'}</p>
      </div>
      <div class="grid grid-cols-2 gap-3">
        <button id="desktop-prev-word" ${!hasPrev ? 'disabled' : ''} aria-keyshortcuts="ArrowLeft" title="Попереднє слово (←)" class="min-h-[44px] rounded-xl border border-borderline text-xs font-semibold ${hasPrev ? 'bg-card text-ink' : 'opacity-40'}">← Попереднє</button>
        <button id="desktop-next-word" ${!hasNext ? 'disabled' : ''} aria-keyshortcuts="ArrowRight" title="Наступне слово (→)" class="min-h-[44px] rounded-xl text-xs font-semibold ${hasNext ? 'bg-ink text-paper' : 'opacity-40'}">Наступне →</button>
      </div>
    </div>
  `;
}

function bindDesktopInspectorSwipe() {
  const card = document.getElementById('desktop-word-inspector');
  if (!card || card.dataset.swipeBound === '1') return;
  card.dataset.swipeBound = '1';
  let startX = 0;
  let startY = 0;
  let dragX = 0;
  let dragging = false;
  let locked = false;
  let closing = false;

  card.addEventListener('touchstart', (e) => {
    if (closing || !e.touches || e.touches.length !== 1) return;
    startX = e.touches[0].clientX;
    startY = e.touches[0].clientY;
    dragX = 0;
    dragging = false;
    locked = false;
  }, { passive: true });

  card.addEventListener('touchmove', (e) => {
    if (closing || !e.touches || e.touches.length !== 1) return;
    const dx = e.touches[0].clientX - startX;
    const dy = e.touches[0].clientY - startY;
    if (!dragging && !locked) {
      if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;
      if (Math.abs(dy) >= Math.abs(dx) || dx <= 0) {
        locked = true;
        return;
      }
      dragging = true;
      card.classList.add('swiping');
    }
    if (!dragging) return;
    dragX = Math.max(0, dx);
    card.style.transform = `translateX(${dragX}px)`;
    card.style.opacity = String(Math.max(0.45, 1 - dragX / 420));
    if (e.cancelable) e.preventDefault();
  }, { passive: false });

  const finish = () => {
    if (!dragging) return;
    dragging = false;
    card.classList.remove('swiping');
    if (dragX > 80) {
      closing = true;
      card.style.transform = 'translateX(110%)';
      card.style.opacity = '0';
      setTimeout(() => {
        card.style.transform = '';
        card.style.opacity = '';
        closing = false;
        clearSelectedWordOptimized();
      }, 160);
    } else {
      card.style.transform = '';
      card.style.opacity = '';
    }
    dragX = 0;
  };

  card.addEventListener('touchend', finish, { passive: true });
  card.addEventListener('touchcancel', finish, { passive: true });
}

export function bindDesktopInspectorEvents() {
  bindDesktopInspectorSwipe();
  const clearBtn = document.getElementById('desktop-clear-word');
  if (clearBtn) clearBtn.addEventListener('click', clearSelectedWordOptimized);
  const prevBtn = document.getElementById('desktop-prev-word');
  if (prevBtn) prevBtn.addEventListener('click', () => { if (state.activeWordFlatIndex > 0) selectWordOptimized(state.activeWordFlatIndex - 1, { record: 'replace' }); });
  const nextBtn = document.getElementById('desktop-next-word');
  if (nextBtn) nextBtn.addEventListener('click', () => {
    const total = getFlattenedSceneWords(getSelectedScene()).length;
    if (state.activeWordFlatIndex !== null && state.activeWordFlatIndex < total - 1) selectWordOptimized(state.activeWordFlatIndex + 1, { record: 'replace' });
  });
  const pronounceBtn = document.querySelector('[data-pronounce-word]');
  if (pronounceBtn) pronounceBtn.addEventListener('click', () => playPronunciation(pronounceBtn.dataset.pronounceWord, pronounceBtn));
}

export function bindSearchClearButtons() {
  document.querySelectorAll('[data-clear-search]').forEach(btn => {
    btn.addEventListener('click', () => {
      const inputId = btn.dataset.clearSearch;
      state.searchQuery = '';
      render();
      const input = document.getElementById(inputId);
      if (input) input.focus();
    });
  });
}

export function bindDesktopEvents() {
  document.querySelectorAll('[data-toggle-panel]').forEach(btn => {
    btn.addEventListener('click', () => toggleWorkspacePanel({ source: btn.dataset.toggleSource || 'header' }));
  });
  const searchInput = document.getElementById('desktop-search');
  if (searchInput) {
    searchInput.addEventListener('input', (e) => {
      state.searchQuery = e.target.value;
      render();
      const next = document.getElementById('desktop-search');
      if (next) { next.focus(); next.setSelectionRange(next.value.length, next.value.length); }
    });
  }
  document.querySelectorAll('[data-search-result]').forEach(btn => {
    btn.addEventListener('click', () => openSearchResult(
      btn.dataset.resultOpera,
      btn.dataset.resultScene,
      btn.dataset.resultLine || ''
    ));
  });
  document.querySelectorAll('[data-play-aria]').forEach(btn => {
    btn.addEventListener('click', () => {
      const aria = getSceneArias(getSelectedScene()).find(item => item.id === btn.dataset.playAria);
      playAria(aria, btn);
    });
  });
  document.querySelectorAll('.desktop-lang-chip').forEach(btn => {
    btn.addEventListener('click', () => { state.languageFilter = btn.dataset.lang; persistUI(); render(); });
  });
  document.querySelectorAll('[data-scene-sort]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const next = btn.dataset.sceneSort === 'number' ? 'number' : 'scene';
      if (state.sceneSort === next) return;
      state.sceneSort = next;
      if (next === 'number') {
        const opera = getSelectedOpera();
        if (opera) {
          const allPromise = loadAllOperaActs(opera);
          const loading = (opera.acts || []).some(act => getActLoadInfo(opera, act).status === 'loading');
          if (loading) {
            persistUI();
            render();
          }
          await allPromise;
        }
      }
      persistUI();
      render();
    });
  });
  document.querySelectorAll('[data-open-opera]').forEach(btn => {
    btn.addEventListener('click', () => openOpera(btn.dataset.openOpera, { fromLocal: state.returnToLocal }));
  });
  const backToCatalog = document.getElementById('desktop-back-to-catalog');
  if (backToCatalog) backToCatalog.addEventListener('click', () => {
    if (state.returnToLocal) openLocalCatalog();
    else openOperaCatalog();
  });
  document.getElementById('desktop-clear-piece-view')?.addEventListener('click', () => {
    state.pieceView = null;
    state.pendingPieceScroll = null;
    persistUI();
    render();
  });
  document.querySelectorAll('[data-read-mode]').forEach(btn => {
    btn.addEventListener('click', () => {
      const next = btn.dataset.readMode === 'role' ? 'role' : 'all';
      if (state.readMode === next) return;
      state.readMode = next;
      state.activeWordFlatIndex = null;
      if (next === 'role') {
        const firstRole = getPresentRoleIds(getSelectedScene())[0];
        if (firstRole) state.selectedRoleId = firstRole;
      } else {
        state.selectedRoleId = 'all';
      }
      persistUI();
      render();
    });
  });

  document.querySelectorAll('[data-opera-piece-filter]').forEach(btn => {
    btn.addEventListener('click', () => {
      const next = btn.dataset.operaPieceFilter;
      if (!['all','aria','recitative','ensemble'].includes(next) || state.operaPieceFilter === next) return;
      state.operaPieceFilter = next;
      expandedHiddenBlocks.clear();
      state.activeWordFlatIndex = null;
      persistUI();
      render();
    });
  });
  document.querySelectorAll('[data-toggle-act]').forEach(btn => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.toggleAct || '';
      if (!key) return;
      const current = actExpandState.get(key);
      const renderedExpanded = btn.getAttribute('aria-expanded') === 'true';
      const next = current === undefined ? !renderedExpanded : !current;
      actExpandState.set(key, next);
      render();
    });
  });
  document.querySelectorAll('[data-toggle-hidden-block]').forEach(btn => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.toggleHiddenBlock || '';
      if (!key) return;
      if (expandedHiddenBlocks.has(key)) expandedHiddenBlocks.delete(key); else expandedHiddenBlocks.add(key);
      state.activeWordFlatIndex = null;
      render();
    });
  });
  document.querySelectorAll('[data-select-scene]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const pieceTarget = btn.dataset.scenePieceTarget
        ? { sceneId: btn.dataset.selectScene, pieceId: btn.dataset.scenePieceTarget, lineId: btn.dataset.sceneLineTarget || '' }
        : null;
      const pieceView = btn.dataset.scenePieceTarget
        ? {
            operaId: btn.dataset.selectOpera || state.selectedOperaId,
            sceneId: btn.dataset.selectScene,
            pieceId: btn.dataset.scenePieceTarget,
            lineId: btn.dataset.sceneLineTarget || '',
            kindLabel: btn.dataset.pieceKindLabel || '',
            form: btn.dataset.pieceFormLabel || '',
            title: btn.dataset.pieceIncipit || btn.dataset.pieceFormLabel || btn.dataset.pieceKindLabel || ''
          }
        : null;
      await openScene(btn.dataset.selectOpera, btn.dataset.selectScene, { pieceTarget, pieceView });
    });
  });
  document.querySelectorAll('[data-nav-scene]').forEach(btn => {
    btn.addEventListener('click', () => {
      const targetId = btn.dataset.navScene;
      if (!targetId) return;
      if (state.readerMode && isReaderModeActive()) {
        startSceneTurn(targetId);
        return;
      }
      openScene(state.selectedOperaId, targetId).then(() => {
        const reader = document.getElementById('desktop-reader');
        if (reader) reader.scrollTo?.({ top: 0, behavior: 'smooth' });
        window.scrollTo({ top: 0, behavior: 'smooth' });
      });
    });
  });
  document.querySelectorAll('[data-select-role]').forEach(btn => {
    btn.addEventListener('click', () => {
      const clickedRole = btn.dataset.selectRole;
      if (state.readMode === 'role') {
        state.selectedRoleId = clickedRole;
      } else {
        state.selectedRoleId = state.selectedRoleId === clickedRole ? 'all' : clickedRole;
      }
      state.activeWordFlatIndex = null;
      persistUI();
      render();
    });
  });
  const dimBtn = document.getElementById('toggle-dim-roles');
  if (dimBtn) dimBtn.addEventListener('click', () => { state.dimOtherRoles = !state.dimOtherRoles; persistUI(); render(); });
  bindWordChipEvents();
}

export function bindChamberControls() {
  document.querySelectorAll('[data-chamber-select-role-to-picks]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const roleId = btn.dataset.chamberSelectRoleToPicks;
      const work = getSelectedOpera();
      if (!work || !roleId) return;
      const numbers = getChamberNumbers(work);
      const sceneHasRole = (scene) => {
        const act = findActMetaBySceneId(work, scene.id);
        const cached = act && act.file ? loadedActsCache.get(act.file) : null;
        const fullScene = cached && Array.isArray(cached.scenes)
          ? cached.scenes.find(item => item.id === scene.id)
          : null;
        const source = fullScene || scene;
        const roles = new Set(Array.isArray(source.roles) ? source.roles : []);
        getPresentRoleIds(source).forEach(id => roles.add(id));
        return roles.has(roleId);
      };
      const matching = numbers.filter(sceneHasRole);
      if (!matching.length) {
        showToast('Для цієї партії номерів не знайдено.');
        return;
      }
      const selection = getChamberSelectionIds(work.id);
      const newlyAdded = matching.filter(scene => !selection.has(scene.id));
      if (!newlyAdded.length) {
        showToast('Ці номери вже у вибраних.');
        return;
      }
      newlyAdded.forEach(scene => selection.add(scene.id));
      setChamberBucket('selections', work.id, Array.from(selection));
      persistUI();
      showToast(`Додано до вибраних номерів: ${newlyAdded.length} ${pluralUk(newlyAdded.length, 'номер', 'номери', 'номерів')}.`, {
        duration: 6000,
        action: {
          label: 'Показати',
          onClick: () => { setChamberView('selection'); }
        }
      });
      render();
    });
  });
  document.querySelectorAll('[data-open-chamber-catalog]').forEach(btn => {
    btn.addEventListener('click', openChamberCatalog);
  });
  document.querySelectorAll('[data-open-arias-catalog]').forEach(btn => {
    btn.addEventListener('click', openAriasCatalog);
  });
  // Явна навігація: ця кнопка не є жестом back і не може вивести зі застосунку.
  document.querySelectorAll('[data-arias-back-opera]').forEach(btn => {
    btn.addEventListener('click', () => openOperaCatalog());
  });
  document.querySelectorAll('[data-aria-index]').forEach(btn => {
    btn.addEventListener('click', () => openOperaAria(btn.dataset.ariaIndex));
  });
  document.querySelectorAll('[data-aria-search]').forEach(input => {
    input.addEventListener('input', (e) => {
      state.ariaSearchQuery = e.target.value;
      render();
      const next = document.querySelector('[data-aria-search]');
      if (next) { next.focus(); next.setSelectionRange(next.value.length, next.value.length); }
    });
  });
  document.querySelectorAll('[data-clear-aria-search]').forEach(btn => {
    btn.addEventListener('click', () => {
      state.ariaSearchQuery = '';
      render();
      document.querySelector('[data-aria-search]')?.focus();
    });
  });
  document.querySelectorAll('[data-toggle-aria-opera]').forEach(btn => {
    btn.addEventListener('click', () => {
      const operaId = btn.dataset.toggleAriaOpera;
      if (!operaId) return;
      if (state.expandedAriaOperas.has(operaId)) state.expandedAriaOperas.delete(operaId);
      else state.expandedAriaOperas.add(operaId);
      persistUI();
      render();
    });
  });
  document.querySelectorAll('[data-back-to-opera-catalog]').forEach(btn => {
    btn.addEventListener('click', () => openOperaCatalog());
  });
  document.querySelectorAll('[data-chamber-back-catalog]').forEach(btn => {
    btn.addEventListener('click', () => {
      if (state.returnToLocal) openLocalCatalog();
      else openChamberCatalog();
    });
  });
  document.querySelectorAll('[data-chamber-type-filter]').forEach(btn => {
    btn.addEventListener('click', () => {
      state.chamberTypeFilter = btn.dataset.chamberTypeFilter || 'all';
      persistUI();
      render();
    });
  });
  document.querySelectorAll('[data-chamber-reset-selection-work]').forEach(btn => {
    btn.addEventListener('click', () => {
      const workId = btn.dataset.chamberResetSelectionWork;
      if (!workId) return;
      resetChamberSelectionWithUndo(workId);
    });
  });
  document.querySelectorAll('[data-open-chamber-work]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const workId = btn.dataset.openChamberWork;
      if (!workId) return;
      if (btn.dataset.openChamberView === 'selection') state.chamberView = 'selection';
      await openChamberWork(workId, { fromLocal: state.returnToLocal });
    });
  });
  document.querySelectorAll('[data-chamber-view]').forEach(btn => {
    btn.addEventListener('click', () => {
      if (getEffectiveChamberView() === btn.dataset.chamberView) return;
      setChamberView(btn.dataset.chamberView);
    });
  });
  document.querySelectorAll('[data-chamber-reset-selection]').forEach(btn => {
    btn.addEventListener('click', () => {
      const work = getSelectedOpera();
      if (work) resetChamberSelectionWithUndo(work.id);
    });
  });
  document.querySelectorAll('[data-chamber-open-scene]').forEach(btn => {
    btn.addEventListener('click', async event => {
      const work = getSelectedOpera();
      if (!work) return;
      const sceneId = btn.dataset.chamberOpenScene;
      if (chamberRowQuickAdd && getEffectiveChamberView() !== 'selection') {
        event.stopPropagation();
        setChamberRowMenuOpen(`${work.id}:${sceneId}`);
        return;
      }
      if (!isDesktopViewport()) state.screen = 'reader';
      await goChamberScene(work.id, sceneId);
    });
  });
  document.querySelectorAll('[data-chamber-toggle-select]').forEach(btn => {
    btn.addEventListener('click', () => {
      const work = getSelectedOpera();
      if (!work) return;
      const sceneId = btn.dataset.chamberToggleSelect;
      const isRowMenuAction = Boolean(btn.closest('[data-chamber-row-menu-panel]'));
      const wasSelected = getChamberSelectionIds(work.id).has(sceneId);
      if (isRowMenuAction && !wasSelected) chamberRowQuickAdd = true;
      toggleChamberSelection(work.id, sceneId);
    });
  });

  document.querySelectorAll('[data-chamber-select-all]').forEach(btn => {
    btn.addEventListener('click', () => {
      const work = getSelectedOpera();
      if (work) fillChamberSelection(work.id);
    });
  });
  document.querySelectorAll('[data-chamber-nav]').forEach(btn => {
    btn.addEventListener('click', () => {
      const work = getSelectedOpera();
      if (work) moveChamberScene(work, Number(btn.dataset.chamberNav) || 0);
    });
  });
}

// Мобільні екрани (< 960px)
export function renderMobileTopBar() {
  return `
    <div class="bg-paper border-b border-borderline px-4 py-3 space-y-2.5">
      <div class="flex items-center justify-between gap-3">
        <div class="min-w-0">
          <button type="button" data-go-home aria-label="Libretto Studio — на головну" title="На головну"
            class="brand-home group flex items-center gap-2.5 min-w-0 min-h-[44px] -m-1 p-1 rounded-2xl text-left hover:bg-elevated/70">
            <span class="brand-mark w-9 h-9 rounded-xl bg-accentSolid text-accentInk font-serif font-bold flex items-center justify-center shrink-0">L</span>
            <span class="min-w-0">
              <span class="block text-base font-bold leading-tight text-ink truncate">Libretto Studio</span>
              <span class="block text-[10px] font-bold uppercase tracking-wide text-gold truncate">${escapeHTML(getHeaderContextLabel())}</span>
            </span>
          </button>
        </div>
        ${renderSettingsMenu('mobile')}
      </div>
      ${state.screen === 'catalog' ? `<div class="flex items-center gap-1.5 flex-wrap">${renderSectionNavButtons('compact')}</div>` : ''}
    </div>
  `;
}

export function renderCatalogScreen() {
  const q = state.searchQuery.trim();
  const searchResults = collectSearchResults(q);
  return `<div class="min-h-screen">
    ${renderMobileTopBar()}
    <div class="p-4 space-y-3">
      <div class="px-1">
        <div class="text-[11px] font-bold uppercase text-accent">Каталог</div>
        <h1 class="font-serif text-2xl font-semibold text-ink mt-0.5">Оберіть оперу</h1>
        <p class="text-xs text-muted mt-1 leading-relaxed">Далі оберіть музичний номер — список сцен залишиться під рукою.</p>
      </div>
      <div class="relative">
        <input id="mobile-search" type="text" value="${escapeHTML(state.searchQuery)}" placeholder="Пошук опери, сцени, рядка, слова..."
          class="w-full min-h-[44px] pl-4 pr-11 py-2.5 rounded-xl bg-card border border-borderline text-sm text-ink focus:outline-none focus:border-accent" />
        <button type="button" data-clear-search="mobile-search" aria-label="Очистити пошук" title="Очистити пошук"
          class="absolute right-2 top-1/2 -translate-y-1/2 w-8 h-8 rounded-full flex items-center justify-center text-muted hover:text-ink hover:bg-elevated transition text-lg leading-none ${state.searchQuery ? '' : 'hidden'}">✕</button>
      </div>
      ${q ? `
        <div class="space-y-2">
          <div class="flex items-center justify-between px-1">
            <span class="text-[11px] font-bold uppercase text-muted">Результати</span>
            <span class="text-[11px] text-muted">${searchResults.length}${searchResults.length === 60 ? '+' : ''}</span>
          </div>
          ${searchResults.length === 0 ? `<div class="bg-card border border-borderline rounded-xl px-3 py-3 text-xs text-muted">Нічого не знайдено.</div>` : searchResults.map((result, resultIdx) => `
            <button type="button" data-search-result="${resultIdx}" data-result-opera="${escapeHTML(result.operaId)}" data-result-scene="${escapeHTML(result.sceneId)}" data-result-line="${escapeHTML(result.lineId || '')}"
              class="search-snippet w-full text-left bg-card border border-borderline rounded-xl px-3 py-2.5">
              <div class="flex items-center justify-between gap-2">
                <span class="text-[10px] font-bold uppercase text-accent">${escapeHTML(result.label)}</span>
                <span class="text-[10px] text-muted shrink-0">${escapeHTML(result.meta || '')}</span>
              </div>
              <div class="text-xs font-semibold text-ink mt-1 truncate">${escapeHTML(result.title || '')}</div>
              <div class="text-[11px] text-muted leading-relaxed mt-1">${result.snippet}</div>
            </button>
          `).join('')}
        </div>
      ` : ''}
      ${getOperasByRecent().map(op => {
        const sceneCount = (op.acts || []).reduce((sum, act) => sum + (act.scenes || []).length, 0);
        return `
          <article class="catalog-work-card catalog-work-card--mobile">
            <button type="button" data-opera-id="${op.id}" class="opera-card catalog-work-open">
              <div class="flex items-center gap-2 flex-wrap">
                <span class="text-[11px] text-accent font-bold uppercase">${escapeHTML(getOperaComposer(op))}</span>
                <span class="contents" data-catalog-badge="${escapeHTML(op.id)}">${renderCatalogAvailabilityBadge(op)}</span>
                <span class="text-[11px] px-2 py-0.5 rounded bg-navySoft text-navy font-semibold">${escapeHTML(getOperaLanguage(op))}</span>
                ${op.catalogNumber ? `<span class="text-[11px] px-2 py-0.5 rounded bg-goldSoft text-gold border border-gold/25 font-semibold">${escapeHTML(op.catalogNumber)}</span>` : ''}
              </div>
              <div class="text-lg font-bold mt-1">${escapeHTML(getOperaTitle(op))}</div>
              ${getOperaSubtitle(op) ? `<div class="font-serif italic text-xs text-muted">${escapeHTML(getOperaSubtitle(op))}</div>` : ''}
              <div class="text-[11px] text-muted mt-2">${(op.acts || []).length} ${pluralUk((op.acts || []).length, 'дія', 'дії', 'дій')} · ${sceneCount} ${pluralUk(sceneCount, 'сцена', 'сцени', 'сцен')}</div>
            </button>
            <div class="catalog-work-actions">
              ${renderDownloadNote(op)}
            </div>
          </article>
        `;
      }).join('')}
    </div>
  </div>`;
}
export function bindCatalogEvents() {
  const search = document.getElementById('mobile-search');
  if (search) {
    search.addEventListener('input', (e) => {
      state.searchQuery = e.target.value;
      render();
      const next = document.getElementById('mobile-search');
      if (next) { next.focus(); next.setSelectionRange(next.value.length, next.value.length); }
    });
  }
  document.querySelectorAll('[data-search-result]').forEach(btn => {
    btn.addEventListener('click', () => openSearchResult(
      btn.dataset.resultOpera,
      btn.dataset.resultScene,
      btn.dataset.resultLine || ''
    ));
  });
  document.querySelectorAll('.opera-card').forEach(c => c.addEventListener('click', () => {
    state.selectedOperaId = c.dataset.operaId;
    state.screen = 'scenes';
    persistUI();
    render();
  }));
}
export function renderChamberCatalogScreen() {
  const q = state.searchQuery.trim();
  const searchResults = collectSearchResults(q);
  const works = getFilteredChamberWorks();
  return `<div class="min-h-screen">
    ${renderMobileTopBar()}
    <div class="p-4 space-y-3">
      <button type="button" data-back-to-opera-catalog class="min-h-[44px] px-3 py-2 rounded-xl bg-card border border-borderline text-xs">← Каталог опер</button>
      <div class="px-1">
        <div class="text-[11px] font-bold uppercase text-accent">Окремий розділ</div>
        <h1 class="font-serif text-2xl font-semibold text-ink mt-0.5">Камерний вокал</h1>
        <p class="text-xs text-muted mt-1 leading-relaxed">Романси та вокальні цикли. Додавайте потрібні номери до вибраних, щоб працювати лише з ними.</p>
      </div>
      <div class="relative">
        <input id="mobile-search" type="text" value="${escapeHTML(state.searchQuery)}" placeholder="Пошук твору, номера, рядка, слова..."
          class="w-full min-h-[44px] pl-4 pr-11 py-2.5 rounded-xl bg-card border border-borderline text-sm text-ink focus:outline-none focus:border-accent" />
        <button type="button" data-clear-search="mobile-search" aria-label="Очистити пошук" title="Очистити пошук"
          class="absolute right-2 top-1/2 -translate-y-1/2 w-8 h-8 rounded-full flex items-center justify-center text-muted hover:text-ink hover:bg-elevated transition text-lg leading-none ${state.searchQuery ? '' : 'hidden'}">✕</button>
      </div>
      ${renderChamberTypeFilter('mobile')}
      ${q ? `
        <div class="space-y-2">
          <div class="flex items-center justify-between px-1">
            <span class="text-[11px] font-bold uppercase text-muted">Результати</span>
            <span class="text-[11px] text-muted">${searchResults.length}${searchResults.length === 60 ? '+' : ''}</span>
          </div>
          ${searchResults.length === 0 ? `<div class="bg-card border border-borderline rounded-xl px-3 py-3 text-xs text-muted">Нічого не знайдено.</div>` : searchResults.map((result, resultIdx) => `
            <button type="button" data-search-result="${resultIdx}" data-result-opera="${escapeHTML(result.operaId)}" data-result-scene="${escapeHTML(result.sceneId)}" data-result-line="${escapeHTML(result.lineId || '')}"
              class="search-snippet w-full text-left bg-card border border-borderline rounded-xl px-3 py-2.5">
              <div class="flex items-center justify-between gap-2">
                <span class="text-[10px] font-bold uppercase text-accent">${escapeHTML(result.label)}</span>
                <span class="text-[10px] text-muted shrink-0">${escapeHTML(result.meta || '')}</span>
              </div>
              <div class="text-xs font-semibold text-ink mt-1 truncate">${escapeHTML(result.title || '')}</div>
              <div class="text-[11px] text-muted leading-relaxed mt-1">${result.snippet}</div>
            </button>
          `).join('')}
        </div>
      ` : ''}
      ${(() => {
        const picked = getChamberWorksWithSelections();
        if (!picked.length) return '';
        return `
          <div class="p-3 rounded-2xl bg-accentSoft/40 border border-accent/15 space-y-2">
            <div class="text-[10px] font-bold uppercase text-accent px-1">Мають вибрані номери</div>
            ${picked.map(({ work: pickedWork, count }) => `
              <div class="flex items-center gap-2">
                <button type="button" data-open-chamber-work="${escapeHTML(pickedWork.id)}" data-open-chamber-view="selection" class="flex-1 min-w-0 min-h-[44px] text-left px-3 py-2 rounded-xl bg-card border border-borderline">
                  <div class="text-xs font-semibold text-ink truncate">${escapeHTML(getOperaTitle(pickedWork))}</div>
                  <div class="text-[10px] text-muted">${count} ${pluralUk(count, 'номер', 'номери', 'номерів')}</div>
                </button>
                <button type="button" data-chamber-reset-selection-work="${escapeHTML(pickedWork.id)}" class="shrink-0 min-h-[44px] px-3 rounded-xl bg-card border border-borderline text-[11px] font-semibold text-muted">Очистити</button>
              </div>
            `).join('')}
          </div>
        `;
      })()}
      ${works.length === 0 ? `
        <div class="bg-card border border-borderline rounded-2xl p-5 text-center">
          <div class="text-sm font-semibold text-ink">Творів цього типу ще немає</div>
          <button type="button" data-chamber-type-filter="all" class="mt-3 min-h-[36px] px-3 rounded-xl bg-ink text-paper text-xs font-semibold">Показати всі</button>
        </div>
      ` : works.map(work => {
        const count = getChamberNumbers(work).length;
        return `
          <article class="catalog-work-card catalog-work-card--mobile">
            <button type="button" data-open-chamber-work="${escapeHTML(work.id)}" class="catalog-work-open">
              <div class="flex items-center gap-2 flex-wrap">
                <span class="text-[11px] text-accent font-bold uppercase">${escapeHTML(getOperaComposer(work))}</span>
                <span class="contents" data-catalog-badge="${escapeHTML(work.id)}">${renderCatalogAvailabilityBadge(work)}</span>
                <span class="text-[11px] px-2 py-0.5 rounded bg-navySoft text-navy font-semibold">${escapeHTML(getChamberTypeLabel(work))}</span>
                <span class="text-[11px] px-2 py-0.5 rounded bg-goldSoft text-gold border border-gold/25 font-semibold">${escapeHTML(getOperaLanguage(work))}</span>
              </div>
              <div class="text-lg font-bold mt-1">${escapeHTML(getOperaTitle(work))}</div>
              ${getOperaSubtitle(work) ? `<div class="font-serif italic text-xs text-muted">${escapeHTML(getOperaSubtitle(work))}</div>` : ''}
              <div class="text-[11px] text-muted mt-2">${work.catalogNumber ? `${escapeHTML(work.catalogNumber)} · ` : ''}${count} ${pluralUk(count, 'номер', 'номери', 'номерів')}${work.librettist ? ` · ${escapeHTML(work.librettist)}` : ''}</div>
            </button>
            <div class="catalog-work-actions">
              ${renderDownloadNote(work)}
            </div>
          </article>
        `;
      }).join('')}
    </div>
  </div>`;
}

function filterAriaEntries(entries, query) {
  const q = normalizeSearch(query);
  if (!q) return entries;
  return entries.filter(entry => normalizeSearch([
    entry.title, entry.number, entry.formOriginal, entry.incipit,
    entry.operaTitle, entry.composer, entry.actTitle, entry.sceneTitle,
    entry.badge, ...entry.roles
  ].filter(Boolean).join(' ')).includes(q));
}

function renderAriaSearchBox() {
  return `
    <div class="relative">
      <input data-aria-search type="text" value="${escapeHTML(state.ariaSearchQuery)}" placeholder="Пошук арії, номера, опери, партії..."
        class="w-full min-h-[44px] pl-4 pr-11 py-2.5 rounded-xl bg-card border border-borderline text-sm text-ink focus:outline-none focus:border-accent" />
      <button type="button" data-clear-aria-search aria-label="Очистити пошук" title="Очистити пошук"
        class="absolute right-2 top-1/2 -translate-y-1/2 w-8 h-8 rounded-full flex items-center justify-center text-muted hover:text-ink hover:bg-elevated transition text-lg leading-none ${state.ariaSearchQuery ? '' : 'hidden'}">✕</button>
    </div>
  `;
}

function renderAriaGroups(entries, variant) {
  if (ariasLoading) {
    return `
      <div class="bg-card border border-borderline rounded-2xl p-6 text-center" role="status" aria-live="polite">
        <div class="flex items-center justify-center gap-2 text-sm text-muted">
          <span class="inline-block w-4 h-4 rounded-full border-2 border-borderline border-t-accent animate-spin" aria-hidden="true"></span>
          <span>Завантаження арій…</span>
        </div>
      </div>
    `;
  }
  const failures = getAriaLoadFailures();
  const failuresHtml = failures.length ? `
    <div class="bg-card border border-gold/35 rounded-2xl p-4 space-y-2.5" role="alert">
      <div class="text-sm font-semibold text-ink">Не вдалося завантажити частину дій</div>
      <p class="text-xs text-muted leading-relaxed">Арії з цих дій зараз не показані: ${failures.map(item => escapeHTML(getActTitle(item.act))).join(', ')}. Решта списку доступна нижче.</p>
      <button type="button" data-retry-arias class="min-h-[36px] px-3 rounded-xl bg-ink text-paper text-xs font-semibold hover:opacity-90 transition">Повторити</button>
    </div>
  ` : '';
  // Індекс має вказувати в повний список, інакше пошук ламає відкриття арії.
  const filtered = filterAriaEntries(entries.map((entry, index) => ({ ...entry, index })), state.ariaSearchQuery);
  if (!filtered.length) {
    return `${failuresHtml}
    <div class="bg-card border border-borderline rounded-2xl p-6 text-center space-y-2">
      <div class="text-sm font-semibold text-ink">${state.ariaSearchQuery.trim() ? 'Нічого не знайдено' : (failures.length ? 'Арії не завантажилися' : 'Арій поки не знайдено')}</div>
      <div class="text-xs text-muted">${failures.length ? 'Спробуйте повторити завантаження дій.' : 'Список складається з оперних номерів, які потрапляють під фільтр «Тільки арії».'}</div>
    </div>`;
  }
  const groups = new Map();
  filtered.forEach(entry => {
    if (!groups.has(entry.operaId)) groups.set(entry.operaId, []);
    groups.get(entry.operaId).push(entry);
  });
  const desktop = variant === 'desktop';
  const buttonClass = desktop
    ? 'w-full text-left bg-card border border-borderline hover:border-accent/60 rounded-xl px-4 py-3.5 transition'
    : 'w-full text-left bg-card border border-borderline rounded-xl px-3.5 py-3';
  const searching = !!state.ariaSearchQuery.trim();
  return `${failuresHtml}<div class="${desktop ? 'space-y-4' : 'space-y-3'}">
    ${Array.from(groups, ([operaId, list]) => {
      const expanded = searching || state.expandedAriaOperas.has(operaId);
      return `
      <section class="rounded-2xl border border-borderline bg-elevated/40 overflow-hidden">
        <button type="button" data-toggle-aria-opera="${escapeHTML(operaId)}" aria-expanded="${expanded}"
          class="w-full flex items-center justify-between gap-3 px-3.5 py-3 text-left hover:bg-card transition">
          <span class="flex items-center gap-2 min-w-0">
            <span class="text-xs text-muted w-3 shrink-0">${expanded ? '▾' : '▸'}</span>
            <span class="font-serif text-base font-semibold text-ink truncate">${escapeHTML(list[0].operaTitle)}</span>
            <span class="text-[10px] text-accent font-bold uppercase truncate">${escapeHTML(list[0].composer)}</span>
          </span>
          <span class="text-[11px] text-muted shrink-0">${list.length} ${pluralUk(list.length, 'арія', 'арії', 'арій')}</span>
        </button>
        ${expanded ? `
          <div class="border-t border-borderline p-2 space-y-1.5 bg-paper/60">
            ${list.map(entry => `
              <button type="button" data-aria-index="${entry.index}" class="${buttonClass}">
                <div class="flex items-start justify-between gap-3">
                  <div class="min-w-0">
                    <div class="text-sm font-semibold text-ink">${escapeHTML(entry.title)}</div>
                    <div class="text-[11px] text-muted mt-1">${escapeHTML(entry.actTitle)}${entry.sceneTitle ? ` · ${escapeHTML(entry.sceneTitle)}` : ''}</div>
                  </div>
                  ${entry.roles.length ? `<span class="text-[10px] px-2 py-0.5 rounded bg-navySoft text-navy font-semibold shrink-0">${escapeHTML(entry.roles.slice(0, 2).join(', '))}${entry.roles.length > 2 ? '…' : ''}</span>` : ''}
                </div>
              </button>
            `).join('')}
          </div>
        ` : ''}
      </section>`;
    }).join('')}
  </div>`;
}

export function renderAriasCatalogScreen() {
  return `<div class="min-h-screen">
    ${renderMobileTopBar()}
    <div class="p-4 space-y-3">
      <button type="button" data-arias-back-opera class="px-3 py-2 rounded-xl bg-card border border-borderline text-xs">← Каталог опер</button>
      <div class="px-1">
        <div class="text-[11px] font-bold uppercase text-accent">Арії з опер</div>
        <h1 class="font-serif text-2xl font-semibold text-ink mt-0.5">Окремі арії</h1>
        <p class="text-xs text-muted mt-1 leading-relaxed">Ті самі номери, що й під фільтром «Тільки арії» — зібрані з усіх опер.</p>
      </div>
      ${renderAriaSearchBox()}
      ${renderAriaGroups(collectAriaEntries(), 'mobile')}
    </div>
  </div>`;
}

export function renderDesktopAriasCatalog() {
  return `<div class="min-h-screen">
    ${renderDesktopHeader()}
    <main class="px-7 py-10 flex justify-center">
      <div class="w-full max-w-[1080px] space-y-7">
        <div class="flex items-center justify-between gap-3 flex-wrap">
          <button type="button" data-arias-back-opera class="min-h-[40px] px-3 rounded-xl bg-card border border-borderline text-xs font-semibold text-ink hover:bg-elevated transition">← Каталог опер</button>
          <span class="inline-flex px-2.5 py-0.5 rounded-md bg-goldSoft text-gold border border-gold/25 text-[11px] font-bold uppercase tracking-wide">Арії з опер</span>
        </div>
        <div class="text-center max-w-2xl mx-auto space-y-3">
          <h2 class="font-serif text-4xl font-semibold text-ink">Окремі арії</h2>
          <p class="text-sm text-muted leading-relaxed">Номери з фільтру «Тільки арії» у всіх операх. Клік відкриє сцену з цим фільтром.</p>
        </div>
        <div class="max-w-xl mx-auto w-full">${renderAriaSearchBox()}</div>
        ${renderAriaGroups(collectAriaEntries(), 'desktop')}
      </div>
    </main>
  </div>`;
}

export function renderChamberScenesScreen() {
  const work = getSelectedOpera();
  if (!work) {
    return `<div class="min-h-screen">${renderMobileTopBar()}<div class="p-4"><button data-back-to-opera-catalog class="px-3 py-2 rounded-xl bg-card border border-borderline text-xs">← Каталог</button><div class="p-8 text-center text-sm text-muted">Камерних творів ще немає.</div></div></div>`;
  }
  const numbers = getChamberNumbers(work);
  const selection = getChamberSelectionIds(work.id);
  const hasSelection = selection.size > 0;
  const chamberView = getEffectiveChamberView();
  const list = getChamberDisplayNumbers(work);

  return `<div class="min-h-screen">
    ${renderMobileTopBar()}
    <div class="p-4 space-y-4">
      <button type="button" data-chamber-back-catalog class="min-h-[44px] px-3 py-2 rounded-xl bg-card border border-borderline text-xs">${state.returnToLocal ? '← Моя бібліотека' : '← Камерний вокал'}</button>
      ${renderSectionNavButtons('compact')}
      <div class="flex items-start justify-between gap-3">
        <div class="min-w-0">
          <div class="text-xs font-semibold text-accent">${escapeHTML(getOperaComposer(work))}</div>
          <h1 class="text-xl font-bold mt-0.5">${escapeHTML(getOperaTitle(work))}</h1>
          ${getOperaSubtitle(work) ? `<div class="font-serif italic text-sm text-muted">${escapeHTML(getOperaSubtitle(work))}</div>` : ''}
          <div class="flex items-center gap-1.5 flex-wrap mt-2">
            <span class="text-[11px] px-2 py-0.5 rounded bg-navySoft text-navy font-semibold">${escapeHTML(getChamberTypeLabel(work))}</span>
            ${work.catalogNumber ? `<span class="text-[11px] px-2 py-0.5 rounded bg-goldSoft text-gold border border-gold/25 font-semibold">${escapeHTML(work.catalogNumber)}</span>` : ''}
            <span class="text-[11px] text-muted">${numbers.length} ${pluralUk(numbers.length, 'номер', 'номери', 'номерів')}</span>
          </div>
        </div>
        ${renderWorkMenu(work)}
      </div>

      ${hasSelection ? `
        <div class="grid grid-cols-2 gap-1 p-0.5 rounded-lg bg-elevated border border-borderline" role="group" aria-label="Режим перегляду номерів">
          <button type="button" data-chamber-view="numbers" aria-pressed="${chamberView !== 'selection'}" class="min-w-0 min-h-[44px] px-2 py-1.5 rounded-md text-[11px] leading-tight font-semibold ${
            chamberView !== 'selection' ? 'bg-card text-ink shadow-xs' : 'text-muted'
          }">Номери</button>
          <button type="button" data-chamber-view="selection" aria-pressed="${chamberView === 'selection'}" class="min-w-0 min-h-[44px] px-2 py-1.5 rounded-md text-[11px] leading-tight font-semibold ${
            chamberView === 'selection' ? 'bg-card text-ink shadow-xs' : 'text-muted'
          }">Вибрані номери (${selection.size})</button>
        </div>

        <div class="px-1">
          <span class="text-[11px] text-muted">
            ${chamberView === 'selection' ? `Вибрано ${selection.size} з ${numbers.length}` : 'Усі номери'}
          </span>
        </div>
      ` : ''}

      <div class="space-y-1.5">
        ${list.length === 0 ? `
          <div class="bg-card border border-borderline rounded-2xl p-5 text-center space-y-2">
            <div class="text-sm font-semibold text-ink">${chamberView === 'selection' ? 'Немає вибраних номерів' : 'Немає номерів'}</div>
            ${chamberView === 'selection' ? '<button type="button" data-chamber-view="numbers" class="min-h-[44px] px-3 rounded-xl bg-ink text-paper text-xs font-semibold">До номерів</button>' : ''}
          </div>
        ` : list.map(item => renderChamberNumberRow(work, item, { selection, variant: 'mobile' })).join('')}
      </div>

      ${chamberView === 'selection' && hasSelection ? `
        <div class="flex gap-2">
          <button type="button" data-chamber-view="numbers" class="flex-1 min-h-[44px] px-3 rounded-xl bg-card border border-borderline text-[11px] font-semibold text-muted">До номерів</button>
          <button type="button" data-chamber-reset-selection class="flex-1 min-h-[44px] px-3 rounded-xl bg-card border border-borderline text-[11px] font-semibold text-muted">Очистити вибрані</button>
        </div>
      ` : ''}
    </div>
  </div>`;
}

export function renderChamberReaderScreen() {
  const work = getSelectedOpera();
  if (!work) return renderChamberCatalogScreen();
  const scene = getSelectedScene();
  if (state.readerMode && isReaderModeActive()) {
    return `<div class="reader-mode" data-reader-mode>
      <div class="reader-mode-bar">
        <div class="reader-mode-bar-inner">
          <button type="button" data-exit-reader-mode class="reader-mode-exit" aria-label="Вийти з режиму читання"><span aria-hidden="true">←</span> Звичайний вигляд</button>
        </div>
      </div>
      <main class="reader-mode-content">${renderChamberReaderModeBodyHtml(work, scene)}</main>
    </div>`;
  }
  const showRoleControls = Boolean(scene && getChamberRoleChoiceIds(work, getPresentRoleIds(scene)).size > 1);
  return `<div class="min-h-screen">
    ${renderMobileTopBar()}
    <div class="mobile-reader-sticky px-4 py-2 bg-paper/95 backdrop-blur border-b border-borderline/60 space-y-2">
      <div class="reader-sticky-row flex flex-wrap items-center gap-1.5">
        <button type="button" class="reader-menu-circle" data-toggle-reader-mode aria-label="Режим читання" title="Режим читання">
          <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 5h6a3 3 0 0 1 3 3v12a2.5 2.5 0 0 0-2.5-2.5H3zM21 5h-6a3 3 0 0 0-3 3v12a2.5 2.5 0 0 1 2.5-2.5H21z"/></svg>
        </button>
        <button id="back-to-scenes" class="inline-flex items-center min-h-[44px] px-3 py-2 rounded-xl bg-card border border-borderline text-xs">← Номери</button>
      </div>
      ${showRoleControls ? `
        <div class="reader-sticky-extra flex flex-wrap items-center gap-2">
          ${renderReadingModeSwitcher()}
        </div>
      ` : ''}
    </div>
    <div class="p-4 space-y-4 pb-24">
      ${renderChamberReader(work, scene, 'mobile')}
      ${renderSceneNavButtons(work, scene, 'mobile')}
    </div>
  </div>`;
}

export function renderScenesScreen() {
  const op = getSelectedOpera();
  return `<div class="min-h-screen">
    ${renderMobileTopBar()}
    <div class="p-4 space-y-4">
      <button id="back-to-catalog" class="px-3 py-2 rounded-xl bg-card border border-borderline text-xs">${state.returnToLocal ? '← Моя бібліотека' : '← Каталог'}</button>
      ${renderSectionNavButtons('compact')}
      <div class="flex items-start justify-between gap-3">
        <div class="min-w-0">
          <div class="text-xs font-semibold text-accent">${escapeHTML(getOperaComposer(op))}</div>
          <h1 class="text-xl font-bold mt-0.5">${escapeHTML(getOperaTitle(op))}</h1>
          ${getOperaSubtitle(op) ? `<div class="font-serif italic text-sm text-muted">${escapeHTML(getOperaSubtitle(op))}</div>` : ''}
        </div>
        ${renderWorkMenu(op)}
      </div>
      <div class="flex items-center justify-between gap-2">
        <span class="text-[11px] font-bold uppercase text-muted">Порядок сцен</span>
        ${renderSceneSortSwitcher()}
      </div>
      <div class="text-[10px] text-muted">
        ${state.sceneSort === 'number' ? 'Номери по порядку; речитативи й твори окремо' : 'Сцени в порядку лібрето'}
      </div>
      <div class="space-y-2">
        ${(op.acts || []).map((a, actIndex) => {
          const key = `${op.id}:${a.actIndex}`;
          const expanded = isActExpanded(op, a, actIndex);
          const sceneCount = (a.scenes || []).length;
          const actInfo = getActLoadInfo(op, a);
          const actCountLabel = getActCountLabel(op, a);
          return `
            <section class="bg-card border border-borderline rounded-2xl overflow-hidden">
              <button type="button" data-toggle-act="${escapeHTML(key)}" aria-expanded="${expanded ? 'true' : 'false'}"
                class="w-full flex items-center justify-between gap-3 px-4 py-3 text-left hover:bg-elevated/60 transition">
                <div class="min-w-0">
                  <div class="font-bold text-navy text-sm leading-tight">${escapeHTML(getActTitle(a))}</div>
                  <div class="text-[11px] text-muted mt-0.5">${actCountLabel}</div>
                </div>
                <span class="shrink-0 w-7 h-7 rounded-lg bg-elevated border border-borderline text-muted flex items-center justify-center text-sm" aria-hidden="true">${expanded ? '▾' : '▸'}</span>
              </button>
              ${expanded ? `
                <div class="px-3 pb-3 pt-1 border-t border-borderline/70 space-y-1.5">
                  ${sceneCount === 0 ? `<div class="text-xs text-muted italic px-1 py-2">Поки немає доданих сцен</div>` : state.sceneSort === 'number' && actInfo.status !== 'loaded' ? (
                    actInfo.status === 'error'
                      ? renderActListErrorRow(op, actInfo, 'mobile')
                      : renderActListLoadingRow('mobile')
                  ) : renderSceneBlockList(a.scenes || [], {
                    variant: 'mobile',
                    activeSceneId: state.selectedSceneId,
                    operaId: op.id,
                    actKey: `${op.id}:${a.actIndex}`,
                    actData: loadedActsCache.get(a.file)
                  })}
                </div>
              ` : ''}
            </section>
          `;
        }).join('')}
      </div>
    </div>
  </div>`;
}
export function bindScenesEvents() {
  document.getElementById('back-to-catalog')?.addEventListener('click', backOr);
  document.querySelectorAll('[data-scene-sort]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const next = btn.dataset.sceneSort === 'number' ? 'number' : 'scene';
      if (state.sceneSort === next) return;
      state.sceneSort = next;
      if (next === 'number') {
        const opera = getSelectedOpera();
        if (opera) {
          const allPromise = loadAllOperaActs(opera);
          const loading = (opera.acts || []).some(act => getActLoadInfo(opera, act).status === 'loading');
          if (loading) {
            persistUI();
            render();
          }
          await allPromise;
        }
      }
      persistUI();
      render();
    });
  });
  document.querySelectorAll('[data-toggle-act]').forEach(btn => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.toggleAct || '';
      if (!key) return;
      const current = actExpandState.get(key);
      // If not set yet, compute current default by flipping based on rendered aria-expanded
      const renderedExpanded = btn.getAttribute('aria-expanded') === 'true';
      const next = current === undefined ? !renderedExpanded : !current;
      actExpandState.set(key, next);
      render();
    });
  });
  document.querySelectorAll('[data-scene-id]').forEach(c => c.addEventListener('click', async () => {
    state.scenesScrollY = window.scrollY || 0;
    state.screen = 'reader';
    const pieceTarget = c.dataset.scenePieceTarget
      ? { sceneId: c.dataset.sceneId, pieceId: c.dataset.scenePieceTarget, lineId: c.dataset.sceneLineTarget || '' }
      : null;
    const pieceView = c.dataset.scenePieceTarget
      ? {
          operaId: state.selectedOperaId,
          sceneId: c.dataset.sceneId,
          pieceId: c.dataset.scenePieceTarget,
          lineId: c.dataset.sceneLineTarget || '',
          kindLabel: c.dataset.pieceKindLabel || '',
          form: c.dataset.pieceFormLabel || '',
          title: c.dataset.pieceIncipit || c.dataset.pieceFormLabel || c.dataset.pieceKindLabel || ''
        }
      : null;
    await openScene(state.selectedOperaId, c.dataset.sceneId, { pieceTarget, pieceView });
  }));
}

function renderOperaLinesHtml(scene, opera, effectiveRoleId, isRoleMode, presentRoleIds, runningWordIndex) {
    // Стан завантаження беремо з дії саме цієї сцени: прев'ю сусідньої сцени може належати іншій дії.
    const dataState = getActStateByScene(opera, scene.id);
    if (dataState.kind === 'loading') return renderReaderSkeleton('mobile');
    if (dataState.kind === 'error') return renderActLoadErrorCard(opera, dataState, 'mobile');
    if ((scene.lines || []).length === 0) {
      if (state.pieceView && state.pieceView.sceneId === scene.id) return renderEmptyNumberCard('mobile');
      return `
      <div class="bg-card border border-borderline rounded-2xl p-6 text-center space-y-2">
        <div class="text-sm font-semibold text-ink">У цій сцені немає реплік</div>
        <p class="text-xs text-muted">Файл дії завантажено, але в ньому немає жодного рядка.</p>
      </div>
    `;
    }
    const plainScene = !sceneHasTranslation(scene);
    const renderOperaLineCard = (line, options = {}) => {
      const lineRoles = line.roles || [];
      const isMyLine = effectiveRoleId === 'all' || lineRoles.includes(effectiveRoleId);
      const lineStartFlatIdx = runningWordIndex;
      runningWordIndex += (line.words || []).length;
      const highlightLine = !isRoleMode && effectiveRoleId !== 'all' && isMyLine;
      const section = options.isPieceFirst ? getLineSection(line) : '';
      const showMeta = !options.inPhrase || options.phraseFirst;
      const revealed = !!options.revealed;
      const sectionClass = options.inPhrase
        ? `bg-transparent border-b border-borderline/60 last:border-b-0 p-4 ${!isMyLine && !isRoleMode ? 'opacity-55' : ''} ${highlightLine ? 'bg-accentSoft/20' : ''}`
        : revealed
          ? `bg-transparent p-4 ${!isMyLine && !isRoleMode ? 'opacity-55' : ''} ${highlightLine ? 'bg-accentSoft/20' : ''}`
          : `bg-card border ${highlightLine ? 'border-accent/55' : 'border-borderline'} rounded-2xl p-4 ${!isMyLine && !isRoleMode ? 'opacity-45' : ''}`;

      return `
        <section id="line-${escapeHTML(line.id)}" data-line-id="${escapeHTML(line.id)}" data-piece-id="${escapeHTML(getLinePieceBlockKey(line))}" class="${sectionClass}">
          <div class="flex items-start gap-3">
            <span class="text-xs font-mono ${revealed ? 'text-gold/70' : 'text-muted/75'} w-6 shrink-0 text-center pt-1">${line.num}</span>
            <div class="flex-1 min-w-0 space-y-2">
              <div class="flex items-center gap-1.5 flex-wrap">
                ${showMeta ? `
                  ${lineRoles.map(rId => {
                    const role = getRoleMeta(opera, rId);
                    return `<span class="px-2 py-0.5 rounded text-[10px] font-bold uppercase ${effectiveRoleId === rId ? 'bg-accentSolid text-accentInk' : 'bg-elevated text-ink border border-borderline'}">${escapeHTML(getRoleName(role))}</span>`;
                  }).join('')}
                  ${section ? `<span class="px-2 py-0.5 rounded text-[10px] font-semibold bg-goldSoft text-gold border border-gold/25">${escapeHTML(section)}</span>` : ''}
                ` : ''}
              </div>
              ${renderStageDirection(line, 'text-[11px]')}
              ${plainScene
                ? `<p class="line-prose">${renderPlainLineWords(line)}</p>`
                : `<div class="flex flex-wrap gap-1.5">
                ${(line.words || []).map((word, wi) => {
                  const fIdx = lineStartFlatIdx + wi;
                  const hasNote = Boolean(word.note && word.note.trim());
                  const chipClass = `word-chip inline-flex flex-col items-start min-h-[44px] px-2 py-1.5 rounded-lg border border-transparent ${state.readerMode ? 'word-chip-static' : (state.activeWordFlatIndex === fIdx ? 'is-selected' : 'bg-elevated/50')}`;
                  const chipInner = `
                      <span class="word-original font-serif text-lg leading-tight ${hasNote ? 'has-note-underline' : ''}">${escapeHTML(word.text)}${renderWordFactMark(word)}</span>
                      ${word.literal ? `<span class="word-translation text-[10px] text-muted mt-0.5 leading-snug">${escapeHTML(word.literal)}</span>` : ''}
                    `;
                  return state.readerMode
                    ? `<span class="${chipClass}">${chipInner}</span>`
                    : `<button type="button" data-flat-idx="${fIdx}" class="${chipClass}">${chipInner}</button>`;
                }).join('')}
              </div>`}
              ${line.meaning ? `<div class="text-xs text-muted italic pt-2 border-t ${revealed ? 'border-gold/20' : 'border-borderline/60'}">
                <span class="line-translation">«${escapeHTML(line.meaning)}»</span>
              </div>` : ''}
            </div>
          </div>
        </section>
      `;
    };

    const activePiece = (state.pieceView && state.pieceView.sceneId === scene.id) ? state.pieceView : null;
    if (activePiece && !pieceHasLines(scene, activePiece.pieceId)) return renderEmptyNumberCard('mobile');
    const items = markFirstPieceLines(buildOperaRenderItems(scene, opera, effectiveRoleId, isRoleMode, { pieceId: activePiece ? activePiece.pieceId : '' }));
    const dimContext = isRoleMode && effectiveRoleId !== 'all';
    let out = '';
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item.type === 'line' && item.line.isTempo) {
        out += renderTempoMark(item.line, { dimmed: dimContext });
        continue;
      }
      if (item.type === 'line' && item.line.isStageDirection) {
        out += renderStageDirection(item.line, 'text-[11px]', { standalone: true, dimmed: dimContext });
        continue;
      }
      if (item.type === 'hidden-block') {
        if (!item.expanded) {
          out += `
            <button type="button" data-toggle-hidden-block="${escapeHTML(item.key)}" aria-expanded="false"
              class="w-full flex items-center gap-3 px-3 py-2.5 rounded-xl border border-dashed border-borderline bg-elevated/40 text-muted">
              <span class="flex-1 text-center font-serif italic text-sm tracking-wide">${escapeHTML(item.label)}</span>
              <span class="text-[10px] font-semibold shrink-0">Відкрити</span>
            </button>
          `;
          continue;
        }
        out += `
          <div class="rounded-2xl border border-gold/35 bg-card shadow-xs overflow-hidden">
            <button type="button" data-toggle-hidden-block="${escapeHTML(item.key)}" aria-expanded="true"
              class="w-full flex items-center gap-3 px-3 py-2.5 bg-goldSoft/45 text-ink">
              <span class="flex-1 text-center font-serif italic text-sm tracking-wide">${escapeHTML(item.label)}</span>
              <span class="text-[10px] font-semibold shrink-0 text-gold">Сховати</span>
            </button>
            <div class="border-t border-gold/20 bg-paper/25 divide-y divide-gold/15">`;
        while (i + 1 < items.length && items[i + 1].type === 'line' && items[i + 1].isHiddenRevealed) {
          out += renderOperaLineCard(items[i + 1].line, { revealed: true, isPieceFirst: !!items[i + 1].isPieceFirst });
          i++;
        }
        out += `</div></div>`;
        continue;
      }
      const phrase = collectPhraseItems(items, i);
      i += phrase.length - 1;
      if (phrase.length === 1) {
        out += renderOperaLineCard(phrase[0].line, { revealed: !!phrase[0].isHiddenRevealed, isPieceFirst: !!phrase[0].isPieceFirst });
      } else {
        out += `<div class="phrase-card rounded-2xl border border-borderline bg-card overflow-hidden">${phrase.map((it, idx) => renderOperaLineCard(it.line, { inPhrase: true, phraseFirst: idx === 0, isPieceFirst: !!it.isPieceFirst })).join('')}</div>`;
      }
    }
    return out;
}

/** Сцена з повним текстом із кешу дії; null, якщо дія ще не завантажена. */
function getSceneDataById(opera, sceneId) {
  if (!opera || !sceneId) return null;
  const actMeta = findActMetaBySceneId(opera, sceneId);
  if (!actMeta) return null;
  const cachedAct = actMeta.file ? loadedActsCache.get(actMeta.file) : null;
  const fullScene = cachedAct && Array.isArray(cachedAct.scenes)
    ? cachedAct.scenes.find(sc => sc.id === sceneId)
    : null;
  if (!fullScene) return null;
  return {
    ...fullScene,
    actTitle: actMeta.actTitle || '',
    actTitleOriginal: actMeta.actTitleOriginal || actMeta.actTitle || '',
    actMeta
  };
}

function renderReaderModeHeadHtml(scene, opera, { pieceTitle = '' } = {}) {
  return `<header class="reader-mode-head">
          <div class="text-[11px] font-semibold text-accent">${escapeHTML(getOperaTitle(opera))} · ${escapeHTML(scene.actMeta ? getActTitle(scene.actMeta) : '')} · ${escapeHTML(getSceneNumber(scene))}</div>
          <h1 class="font-serif text-2xl font-semibold mt-1">${escapeHTML(pieceTitle || getSceneTitleDisplay(scene))}</h1>
        </header>`;
}

/** Вміст .reader-mode-content для сцени — спільний для поточної сторінки й прев'ю сусідньої. */
function renderReaderModeBodyHtml(scene, opera, { pieceTitle = '' } = {}) {
  const presentRoleIds = getPresentRoleIds(scene);
  const effectiveRoleId = getEffectiveRoleId(scene);
  const isRoleMode = state.readMode === 'role';
  const linesHtml = renderOperaLinesHtml(scene, opera, effectiveRoleId, isRoleMode, presentRoleIds, 0);
  return `${renderReaderModeHeadHtml(scene, opera, { pieceTitle })}
        <div class="space-y-3">
          ${linesHtml}
        </div>
        <p class="reader-mode-hint">Свайп ліворуч або праворуч — наступна чи попередня сцена</p>`;
}

function renderChamberReaderModeHeadHtml(work, scene) {
  const number = scene ? getSceneNumber(scene) : '';
  const key = scene ? getChamberKey(scene) : '';
  return `<header class="reader-mode-head">
          <div class="text-[11px] font-semibold text-accent">${escapeHTML(getOperaTitle(work))}${number ? ` · ${escapeHTML(number)}` : ''}${key ? ` · ${escapeHTML(key)}` : ''}</div>
          <h1 class="font-serif text-2xl font-semibold mt-1">${escapeHTML(scene ? getSceneTitleDisplay(scene) : '')}</h1>
        </header>`;
}

/** Вміст режиму читання камерного твору — той самий каркас, що й в опері. */
function renderChamberReaderModeBodyHtml(work, scene) {
  const dataState = getReaderActState(work);
  let body;
  if (dataState.kind === 'loading') body = `<div class="space-y-3">${renderReaderSkeleton('mobile')}</div>`;
  else if (dataState.kind === 'error') body = renderActLoadErrorCard(work, dataState, 'mobile');
  else body = renderChamberLines(work, scene, 'mobile');
  return `${renderChamberReaderModeHeadHtml(work, scene)}
        ${body}
        <p class="reader-mode-hint">Свайп ліворуч або праворуч — наступний чи попередній номер</p>`;
}

export function renderReaderScreen() {
  const scene = getSelectedScene();
  const opera = getSelectedOpera();
  const isPiece = state.pieceView && state.pieceView.sceneId === scene.id;

  if (state.readerMode) {
    const pieceTitle = isPiece ? (state.pieceView.title || '') : '';
    return `<div class="reader-mode" data-reader-mode>
      <div class="reader-mode-bar">
        <div class="reader-mode-bar-inner">
          <button type="button" data-exit-reader-mode class="reader-mode-exit" aria-label="Вийти з режиму читання"><span aria-hidden="true">←</span> Звичайний вигляд</button>
        </div>
      </div>
      <main class="reader-mode-content">${renderReaderModeBodyHtml(scene, opera, { pieceTitle })}</main>
    </div>`;
  }

  const presentRoleIds = getPresentRoleIds(scene);
  const effectiveRoleId = getEffectiveRoleId(scene);
  const isRoleMode = state.readMode === 'role';
  const arias = getSceneArias(scene);
  const linesHtml = renderOperaLinesHtml(scene, opera, effectiveRoleId, isRoleMode, presentRoleIds, 0);

  return `<div class="min-h-screen">
    ${renderMobileTopBar()}
    <div class="mobile-reader-sticky px-4 py-2 bg-paper/95 backdrop-blur border-b border-borderline/60 space-y-2">
      <div class="reader-sticky-row flex flex-wrap items-center gap-1.5">
        <button type="button" class="reader-menu-circle" data-toggle-reader-mode aria-label="Режим читання" title="Режим читання">
          <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 5h6a3 3 0 0 1 3 3v12a2.5 2.5 0 0 0-2.5-2.5H3zM21 5h-6a3 3 0 0 0-3 3v12a2.5 2.5 0 0 1 2.5-2.5H21z"/></svg>
        </button>
        <button id="back-to-scenes" class="inline-flex items-center min-h-[44px] px-3 py-2 rounded-xl bg-card border border-borderline text-xs">← Сцени</button>
      </div>
      <div class="reader-sticky-extra flex flex-wrap items-center gap-2">
        ${renderReadingModeSwitcher()}
        ${renderOperaPieceFilterSwitcher()}
      </div>
    </div>
    <div class="p-4 space-y-4 pb-24">
      <div class="bg-card border border-borderline rounded-2xl p-4 space-y-3">
        <div>
          <div class="text-[11px] font-semibold text-accent flex items-center gap-1.5 flex-wrap">
            <span>${escapeHTML(getOperaTitle(opera))}</span>
            <span>· ${escapeHTML(scene.actMeta ? getActTitle(scene.actMeta) : '')}</span>
            <span>· ${escapeHTML(getSceneNumber(scene))}</span>
            ${state.pieceView && state.pieceView.sceneId === scene.id ? `<span>· ${escapeHTML(state.pieceView.kindLabel || 'Номер')}</span>` : ''}
          </div>
          <h1 class="font-serif text-xl font-semibold mt-1">${escapeHTML(state.pieceView && state.pieceView.sceneId === scene.id ? (state.pieceView.title || getSceneTitleDisplay(scene)) : getSceneTitleDisplay(scene))}</h1>
          ${state.pieceView && state.pieceView.sceneId === scene.id && state.pieceView.form && normalizeSearch(state.pieceView.form) !== normalizeSearch(state.pieceView.title || '') ? `<p class="text-xs text-muted mt-1">${escapeHTML(state.pieceView.form)}</p>` : ''}
          ${!(state.pieceView && state.pieceView.sceneId === scene.id) && getSceneSetting(scene) ? `<p class="text-xs text-muted italic mt-1.5">${escapeHTML(getSceneSetting(scene))}</p>` : ''}
          ${state.pieceView && state.pieceView.sceneId === scene.id ? `<div class="mt-2"><button type="button" id="mobile-clear-piece-view" class="min-h-[34px] px-3 rounded-xl bg-elevated border border-borderline text-xs font-semibold text-ink">Показати всю сцену</button></div>` : ''}
          ${!(state.pieceView && state.pieceView.sceneId === scene.id) && arias.length ? `
            <div class="flex flex-wrap gap-2 mt-3">
              ${arias.map(aria => `
                <button type="button" data-play-aria="${escapeHTML(aria.id)}" aria-pressed="false" aria-label="Прослухати арію" class="min-h-[36px] px-3 rounded-xl bg-navySoft border border-navy/25 text-navy text-xs font-semibold flex items-center gap-1.5">
                  <span aria-hidden="true">🔊</span><span>${escapeHTML(pickLabel(aria, 'label', 'labelOriginal'))}</span>
                </button>
              `).join('')}
            </div>
          ` : ''}
        </div>

        <div class="flex items-center gap-1.5 flex-wrap pt-3 border-t border-borderline">
          <span class="text-[11px] font-semibold text-muted mr-1">${isRoleMode ? 'Партія:' : 'Моя партія:'}</span>
          ${presentRoleIds.map(roleId => {
            const role = getRoleMeta(opera, roleId);
            const isActive = effectiveRoleId === role.id;
            return `
              <button type="button" data-select-role="${role.id}" class="px-2.5 py-1 rounded-lg text-[11px] font-semibold border transition ${
                isActive ? 'bg-accentSolid text-accentInk border-accent' : 'bg-card text-ink border-borderline'
              }">${escapeHTML(getRoleName(role))}</button>
            `;
          }).join('')}
        </div>
      </div>

      <div class="space-y-3">
        ${linesHtml}
      </div>
      ${renderSceneNavButtons(opera, scene, 'mobile')}
    </div>
  </div>`;
}

/* =========================================================================
   Перехід між сценами в режимі читання (телефон)

   Поточна й сусідня сцени їдуть однією горизонтальною стрічкою: поточна
   зміщується за пальцем (або їде вбік за кнопкою), а сусідня вже змонтована
   в окремому шарі поверх екрана й в'їжджає слідом. Рухаємо лише transform
   (WAAPI), а стан і розмітку оновлюємо один раз — коли новий шар повністю
   закрив екран. Тому немає порожньої паузи, стрибка скролу й повторного
   блимання контенту.
   ========================================================================= */
const scenePreviewCache = new Map();
const SCENE_PREVIEW_CACHE_LIMIT = 8;
const SCENE_TURN_EASING = 'cubic-bezier(0.22, 1, 0.36, 1)';
const SCENE_SWIPE_EASING = 'cubic-bezier(0.25, 0.46, 0.45, 0.94)';
const SCENE_SWIPE_INITIAL_SLOPE = 1.84; // початкова швидкість ease-out-quad: потрібна, щоб продовжити рух пальця без ривка
const SCENE_SWIPE_MIN_SPEED = 0.55; // px/ms — якщо палець завмер перед відпусканням
const SCENE_TURN_MS = 260;
const SCENE_WASH_MS = 150; // reduced-motion / fallback: паперова пелена поверх нової сцени тане до контрасту
const SCENE_WASH_START_OPACITY = 0.5;
let activeSceneTurn = null;
// Горизонтальний свайп між сценами не має випадково повертати верхню панель:
// поки триває жест або одразу після нього, вертикальні коливання пальця ігноруємо.
let horizontalSceneGestureActive = false;
let horizontalSceneGestureAt = -Infinity;
// Панель «← Звичайний вигляд» у режимі читання за замовчуванням схована над стартом
// сторінки; стан переживає повторний render(), але скидається при вході/виході з режиму.
let readerBarRevealed = false;
let readerModeExitPending = false;

function prefersReducedSceneMotion() {
  return Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
}

function getSceneDirection(work, fromId, toId) {
  const { flat } = getReaderSequence(work, fromId);
  const from = flat.findIndex(sc => sc.id === fromId);
  const to = flat.findIndex(sc => sc.id === toId);
  return to >= 0 && to < from ? 'prev' : 'next';
}

function isSceneActCached(work, sceneId) {
  const actMeta = findActMetaBySceneId(work, sceneId);
  return Boolean(actMeta && actMeta.file && loadedActsCache.has(actMeta.file));
}

function getScenePreviewKey(work, sceneId) {
  return [
    work && work.id,
    sceneId,
    state.catalogSection,
    isChamberWork(work) ? getEffectiveChamberView() : '',
    state.readMode,
    state.selectedRoleId,
    state.labelMode,
    state.dimOtherRoles ? 1 : 0,
    state.pieceView ? `${state.pieceView.sceneId}:${state.pieceView.pieceId}` : ''
  ].join('|');
}

function renderScenePreviewHtml(work, sceneId) {
  const chamber = isChamberWork(work);
  const scene = getSceneDataById(work, sceneId);
  if (!scene) {
    // Дія ще не завантажена: показуємо заголовок сцени й скелет, поки вантажиться текст.
    const actMeta = findActMetaBySceneId(work, sceneId);
    const meta = actMeta && (actMeta.scenes || []).find(sc => sc.id === sceneId);
    const sceneMeta = meta ? { ...meta, actMeta } : { id: sceneId, actMeta };
    return `${chamber ? renderChamberReaderModeHeadHtml(work, sceneMeta) : renderReaderModeHeadHtml(sceneMeta, work)}
      <div class="space-y-3">${renderReaderSkeleton('mobile')}</div>`;
  }
  const key = getScenePreviewKey(work, sceneId);
  if (scenePreviewCache.has(key)) return scenePreviewCache.get(key);
  // openScene скидає розгорнуті приховані блоки — прев'ю має збігатися з фінальною сценою.
  const expanded = Array.from(expandedHiddenBlocks);
  expandedHiddenBlocks.clear();
  let html;
  try {
    html = chamber ? renderChamberReaderModeBodyHtml(work, scene) : renderReaderModeBodyHtml(scene, work);
  } finally {
    expanded.forEach(item => expandedHiddenBlocks.add(item));
  }
  scenePreviewCache.set(key, html);
  if (scenePreviewCache.size > SCENE_PREVIEW_CACHE_LIMIT) {
    scenePreviewCache.delete(scenePreviewCache.keys().next().value);
  }
  return html;
}

function setSceneLayerX(el, x) {
  el.style.transform = `translate3d(${x}px, 0, 0)`;
}

function createScenePanel(readerRoot, html, contentTop, meta = {}) {
  const panel = document.createElement('div');
  panel.className = meta.warm ? 'reader-scene-panel is-warm' : 'reader-scene-panel';
  panel.setAttribute('aria-hidden', 'true');
  panel.inert = true;
  if (meta.sceneId) panel.dataset.sceneId = meta.sceneId;
  if (meta.dir) panel.dataset.dir = meta.dir;
  const inner = document.createElement('div');
  inner.className = 'reader-scene-panel-inner';
  inner.style.top = `${Math.max(0, contentTop)}px`;
  inner.innerHTML = `<main class="reader-mode-content">${html}</main>`;
  panel.appendChild(inner);
  readerRoot.appendChild(panel);
  return panel;
}

/* Сусідні сцени заздалегідь монтуються за межами екрана, поки читач не жестикулює:
   тоді перший кадр свайпу не витрачає час на розмітку й розмалювання нової сцени. */
let warmReaderTimerNext = 0;
let warmReaderTimerPrev = 0;

function clearWarmSceneTimers() {
  clearTimeout(warmReaderTimerNext);
  clearTimeout(warmReaderTimerPrev);
  warmReaderTimerNext = 0;
  warmReaderTimerPrev = 0;
}

function scheduleReaderNeighborWarmup() {
  clearWarmSceneTimers();
  if (!isReaderModeActive() || prefersReducedSceneMotion()) return;
  warmReaderTimerNext = setTimeout(() => {
    warmReaderTimerNext = 0;
    const readerRoot = warmSceneNeighbor('next');
    if (!readerRoot) return;
    warmReaderTimerPrev = setTimeout(() => {
      warmReaderTimerPrev = 0;
      warmSceneNeighbor('prev', readerRoot);
    }, 140);
  }, 220);
}

function warmSceneNeighbor(dir, expectedRoot = null) {
  if (activeSceneTurn || !isReaderModeActive()) return null;
  const readerRoot = document.querySelector('.reader-mode');
  const content = readerRoot ? readerRoot.querySelector(':scope > .reader-mode-content') : null;
  const work = getSelectedOpera();
  const scene = getSelectedScene();
  if (!readerRoot || !content || !work || !scene) return null;
  if (expectedRoot && expectedRoot !== readerRoot) return null;
  if (!expectedRoot) dropWarmScenePanels(readerRoot);
  const nav = getReaderSequence(work, scene.id);
  const target = dir === 'next' ? nav.next : nav.prev;
  if (!target || !target.id) return readerRoot;
  if (!isSceneActCached(work, target.id)) {
    // Сусідня дія ще не в кеші: вантажимо її заздалегідь, щоб свайп через межу дій
    // отримав справжній текст сцени, а не скелет. Після завантаження перемонтуємо теплі шари.
    ensureActLoaded(work, target.id).then(() => {
      if (!isSceneActCached(work, target.id)) return;
      if (activeSceneTurn || !isReaderModeActive() || !readerRoot.isConnected) return;
      scheduleReaderNeighborWarmup();
    });
    return readerRoot;
  }
  const contentTop = content.getBoundingClientRect().top + (window.scrollY || 0);
  const width = window.innerWidth || 390;
  const html = renderScenePreviewHtml(work, target.id);
  const panel = createScenePanel(readerRoot, html, contentTop, { sceneId: target.id, dir, warm: true });
  setSceneLayerX(panel, dir === 'next' ? width : -width);
  return readerRoot;
}

function dropWarmScenePanels(readerRoot) {
  if (!readerRoot) return;
  readerRoot.querySelectorAll(':scope > .reader-scene-panel.is-warm').forEach(panel => panel.remove());
}

function takeWarmScenePanel(readerRoot, targetId, dir) {
  if (!readerRoot || !targetId) return null;
  const panels = readerRoot.querySelectorAll(':scope > .reader-scene-panel.is-warm');
  for (const panel of panels) {
    if (panel.dataset.sceneId === targetId && panel.dataset.dir === dir) {
      panel.classList.remove('is-warm');
      return panel;
    }
  }
  return null;
}

window.addEventListener('resize', () => scheduleReaderNeighborWarmup());

function animateSceneTurnLayers(turn, { oldFrom, oldTo, panelFrom, panelTo, duration, easing }) {
  const anims = [];
  if (turn.content && oldFrom !== undefined) {
    anims.push(turn.content.animate(
      [{ transform: `translate3d(${oldFrom}px, 0, 0)` }, { transform: `translate3d(${oldTo}px, 0, 0)` }],
      { duration, easing, fill: 'forwards' }
    ));
  }
  if (turn.panel) {
    anims.push(turn.panel.animate(
      [{ transform: `translate3d(${panelFrom}px, 0, 0)` }, { transform: `translate3d(${panelTo}px, 0, 0)` }],
      { duration, easing, fill: 'forwards' }
    ));
  }
  turn.animations = anims;
  return Promise.all(anims.map(anim => anim.finished.catch(() => {})));
}

/** Reduced motion / fallback: жодного зсуву й жодного подвійного тексту.
    Нова сцена одразу закриває стару своїм непрозорим шаром, а паперова пелена поверх неї
    за 150 мс тане від 50% до повного контрасту — без темної паузи й без накладання сцен. */
function animateSceneVeilWash(turn) {
  const anims = [];
  if (turn.veil) {
    anims.push(turn.veil.animate(
      [{ opacity: SCENE_WASH_START_OPACITY }, { opacity: 0 }],
      { duration: SCENE_WASH_MS, easing: 'ease-out', fill: 'both' }
    ));
  }
  turn.animations = anims;
  return Promise.all(anims.map(anim => anim.finished.catch(() => {})));
}

/** Один намальований кадр у кінцевому стані перед підміною DOM: жодних 1px-стрибків на коміті. */
function waitForScenePaint() {
  return new Promise(resolve => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  });
}

function clearSceneTurn(turn, { keepPanel = false } = {}) {
  if (!turn) return;
  (turn.animations || []).forEach(anim => { try { anim.cancel(); } catch (e) {} });
  turn.animations = [];
  if (turn.panel && turn.panel.isConnected && !keepPanel) turn.panel.remove();
  if (turn.content) {
    turn.content.style.transform = '';
    turn.content.style.opacity = '';
  }
  if (turn.readerRoot) turn.readerRoot.classList.remove('is-scene-turning');
  if (activeSceneTurn === turn) activeSceneTurn = null;
}

function cancelSceneTurn(turn) {
  if (!turn || turn.finished) return;
  turn.phase = 'cancel';
  const dirSign = turn.dir === 'next' ? -1 : 1;
  const panelStart = -dirSign * turn.width;
  const duration = Math.min(220, Math.max(130, 130 + Math.abs(turn.dx) * 0.5));
  animateSceneTurnLayers(turn, {
    oldFrom: turn.dx,
    oldTo: 0,
    panelFrom: panelStart + turn.dx,
    panelTo: panelStart,
    duration,
    easing: SCENE_TURN_EASING
  }).then(() => {
    // Перехід могли примусово завершити новим свайпом — тоді не чіпаємо вже новий стан.
    if (turn.finished || activeSceneTurn !== turn) return;
    // Заздалегідь змонтований сусід повертається на свою позицію й лишається готовим до наступної спроби.
    const keepWarm = Boolean(turn.warmPanel && turn.panel && turn.panel.isConnected && turn.readerRoot && turn.readerRoot.isConnected);
    clearSceneTurn(turn, { keepPanel: keepWarm });
    if (keepWarm) {
      setSceneLayerX(turn.panel, panelStart);
      turn.panel.classList.add('is-warm');
    }
  });
}

function commitSceneDrag(turn) {
  if (!turn || turn.finished) return;
  turn.phase = 'commit';
  const dirSign = turn.dir === 'next' ? -1 : 1;
  const oldTo = dirSign * turn.width;
  const panelStart = -dirSign * turn.width;
  const remainingPx = Math.abs(oldTo - turn.dx);
  // Швидкість відпускання задає темп: крива стартує зі швидкістю пальця й плавно гальмує,
  // а не розганяється ривком. Тривалість — з відстані, що лишилась, у межах 170–300 мс.
  const speed = Math.max(Math.abs(turn.velocity || 0), SCENE_SWIPE_MIN_SPEED);
  const duration = Math.round(Math.min(300, Math.max(170, (SCENE_SWIPE_INITIAL_SLOPE * remainingPx) / speed)));
  animateSceneTurnLayers(turn, {
    oldFrom: turn.dx,
    oldTo,
    panelFrom: panelStart + turn.dx,
    panelTo: 0,
    duration,
    easing: SCENE_SWIPE_EASING
  }).then(() => waitForScenePaint()).then(() => finalizeSceneTurn(turn));
}

function getCachedActDataForScene(opera, sceneId) {
  const actMeta = opera ? findActMetaBySceneId(opera, sceneId) : null;
  return actMeta && actMeta.file ? (loadedActsCache.get(actMeta.file) || null) : null;
}

/** Переносить уже змонтований і розмальований шар нової сцени в справжню сторінку без перебудови. */
function adoptSceneTurnPanel(turn) {
  const root = turn.readerRoot;
  const panel = turn.panel;
  const nextContent = panel ? panel.querySelector('.reader-scene-panel-inner > .reader-mode-content') : null;
  if (!root || !root.isConnected || !nextContent) return false;
  (turn.animations || []).forEach(anim => { try { anim.cancel(); } catch (e) {} });
  turn.animations = [];
  panel.remove();
  if (turn.content && turn.content !== nextContent) turn.content.remove();
  root.classList.remove('is-scene-turning');
  // Готовий <main> переносимо як є: жодного перестворення вузлів і повторного layout.
  root.appendChild(nextContent);
  turn.content = nextContent;
  if (activeSceneTurn === turn) activeSceneTurn = null;
  return true;
}

/** Новий свайп під час доводки попереднього переходу: миттєво завершуємо поточний
    перехід, щоб жест почався вже з нової сцени, а не чекав кінця анімації.
    Повертає false, якщо перехід не можна завершити одразу (сцена ще вантажиться). */
function rushActiveSceneTurn() {
  const turn = activeSceneTurn;
  if (!turn) return true;
  if (turn.phase === 'drag') return false;
  const root = turn.readerRoot;
  if (turn.phase === 'cancel') {
    const dirSign = turn.dir === 'next' ? -1 : 1;
    const panelStart = -dirSign * turn.width;
    const keepWarm = Boolean(turn.warmPanel && turn.panel && turn.panel.isConnected && root && root.isConnected);
    clearSceneTurn(turn, { keepPanel: keepWarm });
    if (keepWarm) {
      setSceneLayerX(turn.panel, panelStart);
      turn.panel.classList.add('is-warm');
    }
    return true;
  }
  if (!turn.hasFullPreview || !turn.panel || !turn.panel.isConnected || !root || !root.isConnected) return false;
  if (!turn.panel.querySelector('.reader-scene-panel-inner > .reader-mode-content')) return false;
  const work = getWorkById(turn.operaId);
  const loadedAct = work ? getCachedActDataForScene(work, turn.targetId) : null;
  if (!work || !loadedAct) return false;
  turn.finished = true;
  dropWarmScenePanels(turn.readerRoot);
  clearWarmSceneTimers();
  window.scrollTo(0, 0);
  hideReaderBar();
  adoptSceneTurnPanel(turn);
  applyAdoptedSceneState(turn.operaId, turn.targetId, loadedAct);
  bindReaderContentEvents(turn.content);
  scheduleReaderNeighborWarmup();
  return true;
}

/** Ті самі зміни стану, що й у openScene, але без render(): DOM уже стоїть на екрані. */
function applyAdoptedSceneState(operaId, sceneId, loadedAct) {
  const work = getWorkById(operaId);
  if (!work) return false;
  stopPronunciation();
  loadAudioManifest();
  state.pendingPieceScroll = null;
  state.pieceView = null;
  if (isChamberWork(work)) {
    state.catalogSection = 'chamber';
    state.selectedChamberId = work.id;
    state.selectedChamberSceneId = sceneId;
  } else {
    state.catalogSection = 'opera';
    state.selectedOperaId = work.id;
    state.selectedSceneId = sceneId;
  }
  state.activeWordFlatIndex = null;
  state.returnToArias = false;
  expandedHiddenBlocks.clear();
  state.currentLoadedAct = loadedAct || null;
  if (sceneId && !state.progress[sceneId]) {
    state.progress[sceneId] = 'in_progress';
    saveJSON(STORAGE_KEY, state.progress);
  }
  recordRecent(work.id, sceneId);
  persistUI();
  // Свайп у режимі читання змінює сцену без повного render(): оновлюємо
  // поточний знімок історії, щоб вихід із режиму читався з актуальної сцени.
  syncNavSnapshot();
  return true;
}

async function finalizeSceneTurn(turn) {
  if (turn.finished) return;
  turn.finished = true;
  turn.phase = 'finalizing';
  dropWarmScenePanels(turn.readerRoot);
  clearWarmSceneTimers();
  // Новий шар щойно закрив екран: під ним оновлюємо сторінку й повертаємо скрол догори.
  turn.panel.inert = false;
  turn.panel.classList.add('is-interactive');
  window.scrollTo(0, 0);
  // Кожна нова сцена (свайп ліворуч/праворуч або кнопка переходу) починається зі
  // згорнутої панелі «← Звичайний вигляд» — так само, як при вході в режим читання.
  hideReaderBar();

  if (turn.hasFullPreview) {
    const work = getWorkById(turn.operaId);
    const loadedAct = work ? getCachedActDataForScene(work, turn.targetId) : null;
    if (work && loadedAct && adoptSceneTurnPanel(turn)) {
      applyAdoptedSceneState(turn.operaId, turn.targetId, loadedAct);
      bindReaderContentEvents(turn.content);
      scheduleReaderNeighborWarmup();
      return;
    }
  }

  // Дія ще вантажилася: під скелетом з'являється справжня сцена, скелет коротко розчиняється.
  try {
    await openScene(turn.operaId, turn.targetId);
  } catch (e) {}
  if (turn.panel.isConnected) {
    const fade = turn.panel.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 150, easing: 'ease-out', fill: 'forwards' });
    await fade.finished.catch(() => {});
  }
  clearSceneTurn(turn);
  scheduleReaderNeighborWarmup();
}

/** Перехід за кнопкою «Наступний/Попередній номер» або зі свайпу з reduced-motion. */
function startSceneTurn(targetId) {
  if (!targetId || activeSceneTurn) return;
  const readerRoot = document.querySelector('.reader-mode');
  const content = readerRoot ? readerRoot.querySelector(':scope > .reader-mode-content') : null;
  const opera = getSelectedOpera();
  const scene = getSelectedScene();
  if (!readerRoot || !content || !opera || !scene || targetId === scene.id) return;

  clearWarmSceneTimers();
  const dir = getSceneDirection(opera, scene.id, targetId);
  const width = window.innerWidth || 390;
  const contentTop = content.getBoundingClientRect().top + (window.scrollY || 0);
  const reduced = prefersReducedSceneMotion();
  const hasFullPreview = isSceneActCached(opera, targetId);
  // Стрічка з двома сценами — лише коли обидві готові й рух не обмежений.
  // Інакше (reduced-motion або сцена ще вантажиться) — перехід-завіса без просторового зсуву.
  const useStrip = !reduced && hasFullPreview;
  const warmPanel = useStrip ? takeWarmScenePanel(readerRoot, targetId, dir) : null;
  const panel = warmPanel || createScenePanel(readerRoot, renderScenePreviewHtml(opera, targetId), contentTop);
  const panelStart = dir === 'next' ? width : -width;
  const contentEnd = dir === 'next' ? -width : width;

  readerRoot.classList.add('is-scene-turning');
  const turn = {
    readerRoot, content, panel, operaId: opera.id, targetId, dir, width, contentTop,
    hasFullPreview, reduced, useStrip, warmPanel: Boolean(warmPanel),
    phase: 'commit', dx: 0, velocity: 0, animations: [], finished: false
  };
  activeSceneTurn = turn;

  if (!useStrip) {
    setSceneLayerX(panel, 0);
    const veil = document.createElement('div');
    veil.className = 'reader-scene-veil';
    // Пелена лягає ПОВЕРХ нової сцени: стара сцена зникає одразу, нова проявляється з-під пелени.
    panel.appendChild(veil);
    turn.veil = veil;
  } else {
    setSceneLayerX(content, 0);
    setSceneLayerX(panel, panelStart);
  }

  (async () => {
    if (!useStrip) {
      await animateSceneVeilWash(turn);
    } else {
      await animateSceneTurnLayers(turn, {
        oldFrom: 0, oldTo: contentEnd, panelFrom: panelStart, panelTo: 0,
        duration: SCENE_TURN_MS, easing: SCENE_TURN_EASING
      });
    }
    await waitForScenePaint();
    await finalizeSceneTurn(turn);
  })();
}

function bindReaderSwipe(readerRoot) {
  if (!readerRoot.querySelector(':scope > .reader-mode-content')) return;
  const getContent = () => readerRoot.querySelector(':scope > .reader-mode-content');
  const reducedQuery = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
  let gesture = null;
  let pullGesture = null;
  let lastSwipeAt = 0;

  readerRoot.addEventListener('touchstart', (e) => {
    horizontalSceneGestureActive = false;
    pullGesture = null;
    // Під час активного перетягування новий жест не починаємо, але під час
    // доводки чи повернення попереднього переходу — можна: його завершимо одразу.
    if (activeSceneTurn && activeSceneTurn.phase === 'drag') { gesture = null; return; }
    if (!e.touches || e.touches.length !== 1) { gesture = null; return; }
    if (e.target && e.target.closest && e.target.closest('.reader-mode-bar')) { gesture = null; return; }
    const t = e.touches[0];
    gesture = {
      startX: t.clientX, startY: t.clientY, lastX: t.clientX,
      lastT: e.timeStamp || performance.now(), velocity: 0,
      phase: 'undecided', turn: null
    };
    // Витягування згорнутої панелі «← Звичайний вигляд» пальцем зверху вниз.
    // Починаємо лише зі стартової позиції, коли панель іще не показана.
    if (readerBarRevealed || (window.scrollY || 0) > 0 || document.body.classList.contains('sheet-open')) return;
    const bar = readerRoot.querySelector(':scope > .reader-mode-bar');
    const barInner = bar ? bar.querySelector(':scope > .reader-mode-bar-inner') : null;
    if (!bar) return;
    pullGesture = {
      bar, startX: t.clientX, startY: t.clientY,
      height: (barInner && barInner.offsetHeight) || 56, pulled: 0, phase: 'undecided'
    };
  }, { passive: true });

  // Непасивний слухач: під час витягування панелі гасимо нативний скрол/відскок.
  readerRoot.addEventListener('touchmove', (e) => {
    if (!pullGesture || !e.touches || e.touches.length !== 1) return;
    const t = e.touches[0];
    const dx = t.clientX - pullGesture.startX;
    const dy = t.clientY - pullGesture.startY;
    if (pullGesture.phase === 'undecided') {
      if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
      // Рух униз від самого верху — наш жест; горизонталь і рух угору лишаємо
      // свайпу між сценами та звичайному прокручуванню.
      if (dy <= 0 || Math.abs(dx) > dy || (window.scrollY || 0) > 0) { pullGesture = null; return; }
      pullGesture.phase = 'pull';
    }
    if (e.cancelable) e.preventDefault();
    pullGesture.pulled = Math.max(0, Math.min(pullGesture.height, dy));
    pullGesture.bar.classList.add('is-pulling');
    pullGesture.bar.style.setProperty('--reader-bar-pull', `${pullGesture.pulled}px`);
  }, { passive: false });

  readerRoot.addEventListener('touchmove', (e) => {
    if (!gesture || !e.touches || e.touches.length !== 1) return;
    const x = e.touches[0].clientX;
    const y = e.touches[0].clientY;
    const dx = x - gesture.startX;
    const dy = y - gesture.startY;
    const now = e.timeStamp || performance.now();

    if (gesture.phase === 'undecided') {
      if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
      if (Math.abs(dx) <= Math.abs(dy) * 1.2) { gesture.phase = 'ignored'; return; }
      // Свайп під час доводки попереднього переходу: доводимо його миттєво,
      // щоб напрямок і ціль нового жесту рахувалися вже з нової сцени.
      if (!rushActiveSceneTurn()) { gesture.phase = 'ignored'; return; }
      const content = getContent();
      const dir = dx < 0 ? 'next' : 'prev';
      const opera = getSelectedOpera();
      const scene = getSelectedScene();
      const nav = getReaderSequence(opera, scene && scene.id);
      const target = (opera && scene && (dir === 'next' ? nav.next : nav.prev)) || null;
      gesture.dir = dir;
      gesture.width = window.innerWidth || 390;
      gesture.lastX = x; gesture.lastT = now; gesture.velocity = 0;
      gesture.target = target;
      lastSwipeAt = performance.now();
      if (!content) { gesture.phase = 'ignored'; return; }
      horizontalSceneGestureActive = true;
      horizontalSceneGestureAt = lastSwipeAt;
      if (reducedQuery && reducedQuery.matches) {
        // Без «прилипання» контенту до пальця: перехід відбудеться після відпускання.
        gesture.phase = 'reduced';
        return;
      }
      if (target && !isSceneActCached(opera, target.id)) {
        // Сусідня дія ще вантажиться: не тягнемо скелет у стрічці. Довантажуємо й на відпусканні
        // або запускаємо готову стрічку, або перехід-завісу без зсуву.
        gesture.phase = 'awaiting';
        ensureActLoaded(opera, target.id);
        return;
      }
      clearWarmSceneTimers();
      const contentTop = content.getBoundingClientRect().top + (window.scrollY || 0);
      const warmPanel = target ? takeWarmScenePanel(readerRoot, target.id, dir) : null;
      const panel = target
        ? (warmPanel || createScenePanel(readerRoot, renderScenePreviewHtml(opera, target.id), contentTop))
        : null;
      const turn = {
        readerRoot, content, panel,
        operaId: opera.id,
        targetId: target ? target.id : null,
        dir, width: gesture.width, contentTop,
        hasTarget: Boolean(target),
        hasFullPreview: Boolean(target && isSceneActCached(opera, target.id)),
        warmPanel: Boolean(warmPanel),
        phase: 'drag', reduced: false, dx: 0, velocity: 0, animations: [], finished: false
      };
      readerRoot.classList.add('is-scene-turning');
      setSceneLayerX(content, 0);
      if (panel) setSceneLayerX(panel, dir === 'next' ? gesture.width : -gesture.width);
      activeSceneTurn = turn;
      gesture.turn = turn;
      gesture.phase = 'drag';
    }

    if (gesture.phase !== 'drag') return;
    const dt = now - gesture.lastT;
    if (dt > 0) gesture.velocity = 0.7 * ((x - gesture.lastX) / dt) + 0.3 * gesture.velocity;
    gesture.lastX = x; gesture.lastT = now;
    const turn = gesture.turn;
    const raw = gesture.dir === 'next' ? Math.min(0, dx) : Math.max(0, dx);
    const shift = turn.hasTarget ? raw : raw * 0.22;
    turn.dx = shift;
    turn.velocity = gesture.velocity;
    setSceneLayerX(turn.content, shift);
    if (turn.panel) setSceneLayerX(turn.panel, (gesture.dir === 'next' ? gesture.width : -gesture.width) + shift);
  }, { passive: true });

  const endSwipe = (e, cancelled) => {
    const g = gesture;
    gesture = null;
    if (!g || g.phase === 'undecided' || g.phase === 'ignored') return;
    horizontalSceneGestureActive = false;
    horizontalSceneGestureAt = performance.now();
    const touch = e.changedTouches && e.changedTouches[0];
    const endX = touch ? touch.clientX : g.lastX;
    const rawDx = endX - g.startX;
    const dx = g.dir === 'next' ? Math.min(0, rawDx) : Math.max(0, rawDx);
    const fresh = g.lastT && (performance.now() - g.lastT) < 120;
    const velocity = fresh ? g.velocity : 0;
    const towardTarget = g.dir === 'next' ? velocity < 0 : velocity > 0;
    const flick = towardTarget && Math.abs(velocity) > 0.4 && Math.abs(dx) > 20;
    const distanceOk = Math.abs(dx) > Math.min(84, g.width * 0.2);
    const decided = !cancelled && Boolean(g.target) && (distanceOk || flick);

    if (g.phase === 'reduced' || g.phase === 'awaiting') {
      if (decided) startSceneTurn(g.target.id);
      return;
    }
    const turn = g.turn;
    if (!turn) return;
    lastSwipeAt = performance.now();
    if (decided) {
      turn.velocity = velocity;
      commitSceneDrag(turn);
    } else {
      cancelSceneTurn(turn);
    }
  };
  const endPull = (cancelled) => {
    const g = pullGesture;
    pullGesture = null;
    if (!g || g.phase !== 'pull') return;
    // Панель вважається витягнутою, коли палець пройшов більшу частину її висоти.
    const threshold = Math.min(84, Math.max(44, g.height * 0.72));
    if (!cancelled && g.pulled >= threshold) revealReaderBar();
    else hideReaderBar();
  };
  readerRoot.addEventListener('touchend', (e) => endSwipe(e, false), { passive: true });
  readerRoot.addEventListener('touchcancel', (e) => endSwipe(e, true), { passive: true });
  readerRoot.addEventListener('touchend', () => endPull(false), { passive: true });
  readerRoot.addEventListener('touchcancel', () => endPull(true), { passive: true });
  // Горизонтальний свайп не має випадково натискати кнопку, на якій він почався.
  readerRoot.addEventListener('click', (e) => {
    if (performance.now() - lastSwipeAt < 350) {
      e.preventDefault();
      e.stopPropagation();
    }
  }, true);
}

export function exitReaderMode() {
  // «← Звичайний вигляд» — це той самий крок назад, що й системний жест:
  // він має зняти запис режиму читання, а не додати ще один поверх нього.
  // Інакше наступний «назад» знову відкривав режим читання.
  if (readerModeExitPending) return;
  readerModeExitPending = true;
  if (requestBack()) return;
  readerModeExitPending = false;
  state.readerMode = false;
  readerBarRevealed = false;
  state.activeWordFlatIndex = null;
  syncReaderViewport();
  render();
}

export function bindReaderEvents() {
  document.querySelectorAll('[data-toggle-reader-mode]').forEach(btn => {
    btn.addEventListener('click', () => {
      state.readerMode = true;
      readerBarRevealed = false;
      state.activeWordFlatIndex = null;
      syncReaderViewport();
      render();
      window.scrollTo(0, 0);
    });
  });
  document.querySelectorAll('[data-exit-reader-mode]').forEach(btn => {
    btn.addEventListener('click', exitReaderMode);
  });
  const readerRoot = document.querySelector('.reader-mode');
  if (readerRoot) {
    bindReaderSwipe(readerRoot);
    scheduleReaderNeighborWarmup();
  }
  // Кнопка «← Сцени» / «← Номери» — той самий крок назад, що й жест/Esc:
  // зі звичайної читалки веде до списку сцен, з «Арій» — назад до «Арій»,
  // з локального модуля — до його сцен, зі збереженого стеку — куди прийшли.
  document.getElementById('back-to-scenes')?.addEventListener('click', () => {
    state.pieceView = null;
    state.pendingPieceScroll = null;
    backOr();
  });
  document.getElementById('mobile-clear-piece-view')?.addEventListener('click', () => {
    state.pieceView = null;
    state.pendingPieceScroll = null;
    persistUI();
    render();
  });
  document.querySelectorAll('[data-read-mode]').forEach(btn => {
    btn.addEventListener('click', () => {
      const next = btn.dataset.readMode === 'role' ? 'role' : 'all';
      if (state.readMode === next) return;
      state.readMode = next;
      state.activeWordFlatIndex = null;
      if (next === 'role') {
        const firstRole = getPresentRoleIds(getSelectedScene())[0];
        if (firstRole) state.selectedRoleId = firstRole;
      } else {
        state.selectedRoleId = 'all';
      }
      persistUI();
      render();
    });
  });

  document.querySelectorAll('[data-opera-piece-filter]').forEach(btn => {
    btn.addEventListener('click', () => {
      const next = btn.dataset.operaPieceFilter;
      if (!['all','aria','recitative','ensemble'].includes(next) || state.operaPieceFilter === next) return;
      state.operaPieceFilter = next;
      expandedHiddenBlocks.clear();
      state.activeWordFlatIndex = null;
      persistUI();
      render();
    });
  });
  document.querySelectorAll('[data-select-role]').forEach(btn => {
    btn.addEventListener('click', () => {
      const clickedRole = btn.dataset.selectRole;
      if (state.readMode === 'role') {
        state.selectedRoleId = clickedRole;
      } else {
        state.selectedRoleId = state.selectedRoleId === clickedRole ? 'all' : clickedRole;
      }
      state.activeWordFlatIndex = null;
      persistUI();
      render();
    });
  });
  bindReaderContentEvents(document);
  bindWordChipEvents();
}

/** Контролери всередині сцени: ними користуються і повний render(), і швидке прийняття готового шару сцени. */
function bindReaderContentEvents(scope) {
  scope.querySelectorAll('[data-toggle-hidden-block]').forEach(btn => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.toggleHiddenBlock || '';
      if (!key) return;
      if (expandedHiddenBlocks.has(key)) expandedHiddenBlocks.delete(key); else expandedHiddenBlocks.add(key);
      state.activeWordFlatIndex = null;
      render();
    });
  });
  scope.querySelectorAll('[data-play-aria]').forEach(btn => {
    btn.addEventListener('click', () => {
      const aria = getSceneArias(getSelectedScene()).find(item => item.id === btn.dataset.playAria);
      playAria(aria, btn);
    });
  });
  scope.querySelectorAll('[data-nav-scene]').forEach(btn => {
    btn.addEventListener('click', () => {
      const targetId = btn.dataset.navScene;
      if (!targetId) return;
      if (state.readerMode && isReaderModeActive()) {
        startSceneTurn(targetId);
        return;
      }
      const work = getSelectedOpera();
      if (!work) return;
      openScene(work.id, targetId).then(() => {
        const reader = document.getElementById('desktop-reader');
        if (reader) reader.scrollTo?.({ top: 0, behavior: 'smooth' });
        window.scrollTo({ top: 0, behavior: 'smooth' });
      });
    });
  });
}

export function renderMobileWordSheet(flatWords, idx) {
  const opera = getSelectedOpera();
  const wordData = flatWords[idx];
  if (!wordData) return '';
  const hasPrev = idx > 0;
  const hasNext = idx < flatWords.length - 1;
  const speakerNames = (wordData.lineRoles || []).map(rId => getRoleName(getRoleMeta(opera, rId))).join(', ');
  return `
    <div class="w-10 h-1 rounded-full bg-borderline mx-auto mb-4"></div>
    <div class="flex items-center justify-between pb-3 border-b border-borderline">
      <div class="min-w-0">
        <div class="text-[11px] font-bold uppercase text-muted">Рядок ${wordData.lineNum} · слово ${idx + 1}/${flatWords.length}</div>
        ${speakerNames ? `<div class="text-[11px] font-semibold text-navy truncate">${escapeHTML(speakerNames)}</div>` : ''}
      </div>
      <button type="button" data-mobile-close-word class="w-9 h-9 rounded-full flex items-center justify-center text-muted bg-elevated" aria-label="Закрити">✕</button>
    </div>
    <div class="mobile-sheet-scroll py-4 space-y-4">
      <div class="flex flex-wrap items-start justify-between gap-3">
        <div class="min-w-fit max-w-full">
          <div class="inline-flex px-2.5 py-1 rounded-md bg-accentSoft text-accent text-xs font-semibold">${escapeHTML(wordData.pos || 'слово')}</div>
          <h2 class="font-serif text-3xl font-semibold text-ink mt-1.5">
            <button type="button" data-copy-value="${escapeHTML(wordData.text)}" aria-label="Копіювати слово: ${escapeHTML(wordData.text)}" title="Натисніть, щоб скопіювати слово" class="inline text-left rounded-md active:opacity-60 transition-colors">${escapeHTML(wordData.text)}</button>
          </h2>
        </div>
        <button type="button" data-pronounce-word="${escapeHTML(wordData.text)}" aria-pressed="false" aria-label="Прослухати вимову" class="shrink-0 min-h-[42px] px-3 rounded-xl bg-navy text-paper text-xs font-semibold flex items-center gap-1.5">
          <span aria-hidden="true">🔊</span><span>Вимова</span>
        </button>
      </div>
${renderIpaBlock(wordData, 'mobile')}
${renderWordFact(wordData, 'mobile')}
      <div class="grid grid-cols-1 gap-2.5">
        <div class="p-3 rounded-xl bg-paper border border-borderline">
          <div class="flex items-start justify-between gap-2">
            <div class="min-w-0">
              <div class="text-[11px] text-muted">Дослівний переклад</div>
              <div class="text-sm font-semibold text-ink mt-0.5">${escapeHTML(wordData.literal || '—')}</div>
            </div>
            ${wordData.literal ? `<button type="button" data-copy-value="${escapeHTML(wordData.literal)}" aria-label="Копіювати переклад слова" title="Копіювати переклад слова" class="shrink-0 mt-0.5 px-1 py-0.5 rounded text-[11px] text-muted/70 active:bg-elevated">⧉</button>` : ''}
          </div>
        </div>
        <div class="p-3 rounded-xl bg-paper border border-borderline">
          <div class="text-[11px] text-muted">Початкова форма</div>
          <button type="button" data-copy-value="${escapeHTML(wordData.base || wordData.text)}" aria-label="Копіювати початкову форму: ${escapeHTML(wordData.base || wordData.text)}" title="Натисніть, щоб скопіювати початкову форму" class="mt-0.5 block max-w-full text-left rounded-md active:opacity-60 transition-colors">
            <span class="font-serif italic text-sm text-ink break-words [overflow-wrap:anywhere]">${escapeHTML(wordData.base || wordData.text)}</span>
          </button>
        </div>
        ${wordData.note ? `
          <div class="p-3 rounded-xl bg-goldSoft border border-gold/25">
            <div class="text-[11px] font-bold uppercase text-gold">Примітка</div>
            <div class="text-xs text-ink mt-0.5">${escapeHTML(wordData.note)}</div>
          </div>
        ` : ''}
      </div>
    </div>
    <div class="grid grid-cols-[1fr_1.4fr] gap-2.5 pt-3 border-t border-borderline">
      <button type="button" data-mobile-prev-word ${!hasPrev ? 'disabled' : ''} class="min-h-[44px] rounded-xl border border-borderline text-xs font-semibold ${hasPrev ? 'bg-card text-ink' : 'opacity-40'}">← Назад</button>
      <button type="button" data-mobile-next-word ${!hasNext ? 'disabled' : ''} class="min-h-[44px] rounded-xl text-xs font-semibold ${hasNext ? 'bg-ink text-paper' : 'opacity-40'}">Далі →</button>
    </div>
  `;
}

export function isMobileWordSheetOpen() {
  const root = document.getElementById('word-sheet-root');
  return !!(root && !root.classList.contains('hidden') && document.body.classList.contains('sheet-open'));
}

export function lockMobileSheetBackground() {
  if (document.body.classList.contains('sheet-open')) return;
  setMobileSheetScrollY(window.scrollY || window.pageYOffset || 0);
  document.body.classList.add('sheet-open');
  document.body.style.position = 'fixed';
  document.body.style.top = `-${mobileSheetScrollY}px`;
  document.body.style.left = '0';
  document.body.style.right = '0';
  document.body.style.width = '100%';
}

export function unlockMobileSheetBackground() {
  if (!document.body.classList.contains('sheet-open')) return;
  document.body.classList.remove('sheet-open');
  document.body.style.position = '';
  document.body.style.top = '';
  document.body.style.left = '';
  document.body.style.right = '';
  document.body.style.width = '';
  window.scrollTo(0, mobileSheetScrollY);
}

export function closeMobileWordSheetAnimated() {
  const root = document.getElementById('word-sheet-root');
  const panel = document.getElementById('word-sheet-panel');
  if (!root || root.classList.contains('hidden')) {
    unlockMobileSheetBackground();
    return;
  }
  if (root.dataset.closing === '1') return;
  root.dataset.closing = '1';
  root.classList.add('sheet-closing');
  const closeDir = panel && panel.dataset.closeDir === 'right' ? 'right' : 'down';
  if (panel) {
    panel.classList.remove('dragging');
    panel.style.opacity = '';
    panel.style.transform = closeDir === 'right' ? 'translateX(100%)' : 'translateY(100%)';
  }
  const finish = () => {
    if (!root || root.dataset.closing !== '1') return;
    root.dataset.closing = '0';
    root.classList.remove('sheet-closing');
    root.classList.add('hidden');
    if (panel) {
      panel.style.transform = 'translateY(100%)';
      panel.style.opacity = '';
      delete panel.dataset.closeDir;
    }
    unlockMobileSheetBackground();
  };
  let done = false;
  const once = () => { if (done) return; done = true; finish(); };
  if (panel) {
    panel.addEventListener('transitionend', (e) => {
      if (e.target === panel && e.propertyName === 'transform') once();
    }, { once: true });
  }
  setTimeout(once, 240);
}

export function bindMobileSheetBackdrop() {
  const root = document.getElementById('word-sheet-root');
  const backdrop = document.getElementById('word-sheet-backdrop');
  if (root && root.dataset.bound !== '1') {
    root.dataset.bound = '1';
    // Блокуємо скрол фону під карткою (iOS/Android), але не чіпаємо саму панель.
    root.addEventListener('touchmove', (e) => {
      const panel = document.getElementById('word-sheet-panel');
      if (panel && panel.contains(e.target)) return;
      e.preventDefault();
    }, { passive: false });
  }
  if (!backdrop || backdrop.dataset.bound === '1') return;
  backdrop.dataset.bound = '1';
  backdrop.addEventListener('click', () => {
    // Tap on backdrop (top area) closes the card and returns to main strip.
    clearSelectedWordOptimized();
  });
}

export function bindMobileSheetDrag(panel) {
  if (!panel || panel.dataset.dragBound === '1') return;
  panel.dataset.dragBound = '1';

  const DISMISS_DISTANCE = 90;
  const CARD_FLICK_SPEED = 0.4; // px/ms
  const CARD_FLICK_MIN_DISTANCE = 18;
  const CARD_TRANSITION_MS = 220;

  let startY = 0;
  let startX = 0;
  let lastX = 0;
  let lastT = 0;
  let dragY = 0;
  let dragX = 0;
  let velocityX = 0;
  let dragging = false;
  let mode = null;
  let locked = false;
  let startedInScroll = false;
  let cardEl = null;
  let neighborEl = null;
  let cardTargetIdx = null;
  let cardDir = 0;
  let cardWidth = 0;
  let cardStartIdx = null;
  let cardSession = '';
  let switching = false;
  let lastCardSwipeAt = -Infinity;
  let snapTimer = 0;
  let commitTimer = 0;

  const scrollEl = () => panel.querySelector('.mobile-sheet-scroll');
  const currentCard = () => panel.querySelector('[data-word-sheet-card]');
  const prefersReducedMotion = () => Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  const resetCard = (el) => {
    if (!el) return;
    el.classList.remove('dragging');
    el.style.transform = '';
    el.style.opacity = '';
  };

  panel.addEventListener('touchstart', (e) => {
    if (switching || !e.touches || e.touches.length !== 1) return;
    const t = e.touches[0];
    startY = t.clientY;
    startX = t.clientX;
    lastX = t.clientX;
    lastT = e.timeStamp || performance.now();
    velocityX = 0;
    dragY = 0;
    dragX = 0;
    dragging = false;
    mode = null;
    locked = false;
    cardEl = currentCard();
    cardTargetIdx = null;
    cardDir = 0;
    cardWidth = 0;
    cardStartIdx = state.activeWordFlatIndex;
    cardSession = panel.dataset.cardSession || '0';
    if (neighborEl && neighborEl.parentNode) neighborEl.parentNode.removeChild(neighborEl);
    neighborEl = null;
    const sc = scrollEl();
    startedInScroll = !!(sc && sc.contains(e.target));
  }, { passive: true });

  panel.addEventListener('touchmove', (e) => {
    if (switching || !e.touches || e.touches.length !== 1) return;
    const now = e.timeStamp || performance.now();
    const x = e.touches[0].clientX;
    const y = e.touches[0].clientY;
    const dy = y - startY;
    const dx = x - startX;
    if (!dragging && !locked) {
      if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
      if (Math.abs(dx) > Math.abs(dy)) {
        if (isPhoneViewport()) {
          // На телефоні горизонтальний свайп перемикає картки слова.
          mode = 'card';
          dragging = true;
          cardEl = cardEl || currentCard();
          cardStartIdx = state.activeWordFlatIndex;
          cardDir = dx < 0 ? 1 : -1; // 1 — наступне слово, -1 — попереднє
          const flatWords = getFlattenedSceneWords(getSelectedScene());
          const target = cardStartIdx === null ? -1 : cardStartIdx + cardDir;
          cardTargetIdx = target >= 0 && target < flatWords.length ? target : null;
          cardWidth = panel.getBoundingClientRect().width || window.innerWidth || 390;
          lastX = startX;
          lastT = now;
          velocityX = 0;
          if (cardEl) cardEl.classList.add('dragging');
          if (cardEl && cardTargetIdx !== null) {
            neighborEl = document.createElement('div');
            neighborEl.className = 'word-sheet-card word-sheet-card--neighbor dragging';
            neighborEl.setAttribute('aria-hidden', 'true');
            neighborEl.inert = true;
            neighborEl.innerHTML = renderMobileWordSheet(flatWords, cardTargetIdx);
            neighborEl.style.transform = `translateX(${cardDir * cardWidth}px)`;
            cardEl.parentNode.appendChild(neighborEl);
          }
        } else if (dx <= 0) {
          locked = true; return; // на планшеті лівий свайп не закриває картку
        } else {
          // На планшеті правий свайп, як і раніше, відкидає картку.
          mode = 'x';
          dragging = true;
          panel.classList.add('dragging');
        }
      } else {
        if (dy <= 0) { locked = true; return; } // свайп угору — звичайний скрол вмісту
        const sc = scrollEl();
        if (startedInScroll && sc && sc.scrollTop > 0) { locked = true; return; }
        mode = 'y';
        dragging = true;
        panel.classList.add('dragging');
      }
    }
    if (!dragging) return;
    if (mode === 'card') {
      const dt = now - lastT;
      if (dt > 0) velocityX = 0.7 * ((x - lastX) / dt) + 0.3 * velocityX;
      lastX = x;
      lastT = now;
      if (cardTargetIdx === null) {
        // На краю списку картка пружно опирається, а не перемикається.
        dragX = dx * 0.22;
        if (cardEl) {
          cardEl.style.transform = `translateX(${dragX}px)`;
          cardEl.style.opacity = String(Math.max(0.72, 1 - Math.abs(dragX) / (cardWidth * 1.6)));
        }
      } else {
        dragX = cardDir === 1 ? Math.min(0, dx) : Math.max(0, dx);
        if (cardEl) {
          cardEl.style.transform = `translateX(${dragX}px)`;
          cardEl.style.opacity = String(Math.max(0.65, 1 - Math.abs(dragX) / (cardWidth * 1.35)));
        }
        if (neighborEl) {
          neighborEl.style.transform = `translateX(${cardDir * cardWidth + dragX}px)`;
        }
      }
    } else if (mode === 'x') {
      dragX = Math.max(0, dx);
      panel.style.transform = `translateX(${dragX}px)`;
      panel.style.opacity = String(Math.max(0.55, 1 - dragX / 480));
    } else {
      dragY = Math.max(0, dy);
      panel.style.transform = `translateY(${dragY}px)`;
    }
    if (e.cancelable) e.preventDefault();
  }, { passive: false });

  const finishCardGesture = (cancelled, endX) => {
    const card = cardEl;
    const neighbor = neighborEl;
    const targetIdx = cardTargetIdx;
    const dir = cardDir;
    const width = cardWidth;
    const startIdx = cardStartIdx;
    const rawDx = endX - startX;
    const dx = dir === 1 ? Math.min(0, rawDx) : Math.max(0, rawDx);
    const fresh = (performance.now() - lastT) < 120;
    const v = fresh ? velocityX : 0;
    const towardTarget = dir === 1 ? v < -CARD_FLICK_SPEED : v > CARD_FLICK_SPEED;
    const distanceThreshold = Math.min(64, width * 0.16);
    const decided = !cancelled && targetIdx !== null
      && (Math.abs(dx) > distanceThreshold || (towardTarget && Math.abs(dx) > CARD_FLICK_MIN_DISTANCE));
    lastCardSwipeAt = performance.now();

    if (card) card.classList.remove('dragging');
    if (neighbor) neighbor.classList.remove('dragging');

    if (decided && card && neighbor) {
      switching = true;
      const exitX = dir === 1 ? -width : width;
      // Фіксуємо поточний кадр, щоб CSS-перехід почався саме з позиції пальця.
      void card.offsetWidth;
      card.style.transform = `translateX(${exitX}px)`;
      card.style.opacity = '0';
      neighbor.style.transform = 'translateX(0px)';
      let committed = false;
      const commit = () => {
        if (committed) return;
        committed = true;
        window.clearTimeout(commitTimer);
        neighbor.removeEventListener('transitionend', onTransitionEnd);
        const stillOpen = isMobileWordSheetOpen()
          && state.activeWordFlatIndex === startIdx
          && (panel.dataset.cardSession || '0') === cardSession;
        if (neighbor.parentNode) neighbor.parentNode.removeChild(neighbor);
        if (neighborEl === neighbor) neighborEl = null;
        if (cardEl === card) cardEl = null;
        resetCard(card);
        switching = false;
        // Якщо картку закрили або перемкнули, поки тривала анімація, не відкриваємо її знову.
        if (stillOpen) selectWordOptimized(targetIdx, { record: 'replace' });
      };
      const onTransitionEnd = (ev) => {
        if (ev.target === neighbor && ev.propertyName === 'transform') commit();
      };
      neighbor.addEventListener('transitionend', onTransitionEnd);
      commitTimer = window.setTimeout(commit, prefersReducedMotion() ? 0 : CARD_TRANSITION_MS + 60);
      return;
    }

    // Скасування або недостатній свайп: картка повертається на місце.
    if (cancelled || prefersReducedMotion()) {
      if (neighbor && neighbor.parentNode) neighbor.parentNode.removeChild(neighbor);
      if (neighborEl === neighbor) neighborEl = null;
      if (card) resetCard(card);
      if (cardEl === card) cardEl = null;
      switching = false;
      return;
    }
    switching = true;
    if (card) {
      void card.offsetWidth;
      card.style.transform = 'translateX(0px)';
      card.style.opacity = '1';
    }
    if (neighbor) neighbor.style.transform = `translateX(${dir * width}px)`;
    window.clearTimeout(snapTimer);
    snapTimer = window.setTimeout(() => {
      if (neighbor && neighbor.parentNode) neighbor.parentNode.removeChild(neighbor);
      if (neighborEl === neighbor) neighborEl = null;
      if (card) resetCard(card);
      if (cardEl === card) cardEl = null;
      switching = false;
    }, CARD_TRANSITION_MS);
  };

  const finishPanelGesture = (cancelled) => {
    panel.classList.remove('dragging');
    panel.style.opacity = '';
    const shouldClose = !cancelled && (mode === 'x' ? dragX > DISMISS_DISTANCE : dragY > DISMISS_DISTANCE);
    if (shouldClose) {
      if (mode === 'x') panel.dataset.closeDir = 'right';
      else delete panel.dataset.closeDir;
      clearSelectedWordOptimized();
    } else {
      panel.style.transform = 'translate(0px, 0px)';
    }
  };

  panel.addEventListener('touchend', (e) => {
    if (!dragging) return;
    dragging = false;
    if (mode === 'card') {
      const touch = e.changedTouches && e.changedTouches[0];
      finishCardGesture(false, touch ? touch.clientX : lastX);
    } else {
      finishPanelGesture(false);
    }
    mode = null;
    locked = false;
    dragY = 0;
    dragX = 0;
  }, { passive: true });

  panel.addEventListener('touchcancel', () => {
    if (!dragging) return;
    dragging = false;
    if (mode === 'card') finishCardGesture(true, lastX);
    else finishPanelGesture(true);
    mode = null;
    locked = false;
    dragY = 0;
    dragX = 0;
  }, { passive: true });

  // Горизонтальний свайп картки не має випадково натискати кнопку під пальцем.
  panel.addEventListener('click', (e) => {
    if (performance.now() - lastCardSwipeAt < 350) {
      e.preventDefault();
      e.stopPropagation();
    }
  }, true);
}

export function openMobileWordSheet(flatIdx) {
  const scene = getSelectedScene();
  const flatWords = getFlattenedSceneWords(scene);
  if (flatIdx < 0 || flatIdx >= flatWords.length) return;

  const root = document.getElementById('word-sheet-root');
  const panel = document.getElementById('word-sheet-panel');
  if (!root || !panel) return;
  const wasOpen = isMobileWordSheetOpen();
  state.activeWordFlatIndex = flatIdx;
  panel.dataset.cardSession = String(Number(panel.dataset.cardSession || '0') + 1);
  delete panel.dataset.closeDir;
  panel.style.opacity = '';
  panel.innerHTML = `<div class="word-sheet-card" data-word-sheet-card>${renderMobileWordSheet(flatWords, flatIdx)}</div>`;
  root.classList.remove('hidden');
  root.classList.remove('sheet-closing');
  root.dataset.closing = '0';
  lockMobileSheetBackground();
  bindMobileSheetBackdrop();
  bindMobileSheetDrag(panel);

  // Keep panel fully visible. If it was already open, don't replay open animation.
  panel.classList.remove('dragging');
  if (!wasOpen) {
    panel.style.transition = 'none';
    panel.style.transform = 'translateY(100%)';
    // Форсуємо layout перед анімацією, щоб перше відкриття не застрягало "напіввідкритим".
    void panel.offsetHeight;
    requestAnimationFrame(() => {
      panel.style.transition = '';
      panel.style.transform = 'translateY(0px)';
    });
  } else {
    panel.style.transform = 'translateY(0px)';
  }

  panel.querySelector('[data-mobile-close-word]')?.addEventListener('click', clearSelectedWordOptimized);
  panel.querySelector('[data-mobile-prev-word]')?.addEventListener('click', () => { if (state.activeWordFlatIndex > 0) selectWordOptimized(state.activeWordFlatIndex - 1, { record: 'replace' }); });
  panel.querySelector('[data-mobile-next-word]')?.addEventListener('click', () => {
    if (state.activeWordFlatIndex !== null && state.activeWordFlatIndex < flatWords.length - 1) selectWordOptimized(state.activeWordFlatIndex + 1, { record: 'replace' });
  });
  const pronounceBtn = panel.querySelector('[data-pronounce-word]');
  if (pronounceBtn) pronounceBtn.addEventListener('click', () => playPronunciation(pronounceBtn.dataset.pronounceWord, pronounceBtn));
}

// Переклад ремарки: на мобільних достатньо тапу, на десктопі — наведення.
export function positionStageTooltip(trigger) {
  const tip = trigger.querySelector('.sd-tooltip');
  if (!tip) return;
  const margin = 8;
  const gap = 9;
  const btn = trigger.getBoundingClientRect();
  const tipRect = tip.getBoundingClientRect();
  const width = tipRect.width;
  const height = tipRect.height;
  const idealLeft = btn.left + btn.width / 2 - width / 2;
  const left = Math.max(margin, Math.min(idealLeft, window.innerWidth - width - margin));
  // Ремарка може стояти біля правого краю: зсуваємо підказку всередину екрана.
  tip.style.setProperty('--sd-shift', `${left - idealLeft}px`);
  const fitsBelow = btn.bottom + gap + height <= window.innerHeight - margin;
  const fitsAbove = btn.top - gap - height >= margin;
  tip.classList.toggle('is-above', !fitsBelow && fitsAbove);
  const arrowLeft = Math.max(14, Math.min(btn.left + btn.width / 2 - left, width - 14));
  tip.style.setProperty('--sd-arrow-left', `${arrowLeft}px`);
}

export function positionOpenStageTooltips() {
  document.querySelectorAll('.sd-trigger:hover, .sd-trigger:focus-visible, .sd-trigger.is-open').forEach(positionStageTooltip);
}

document.addEventListener('mouseover', (event) => {
  const trigger = event.target.closest ? event.target.closest('.sd-trigger') : null;
  if (trigger) positionStageTooltip(trigger);
});
document.addEventListener('focusin', (event) => {
  const trigger = event.target.closest ? event.target.closest('.sd-trigger') : null;
  if (trigger) positionStageTooltip(trigger);
});
document.addEventListener('click', (event) => {
  const remarkBtn = event.target.closest ? event.target.closest('[data-remark-toggle]') : null;
  if (remarkBtn) {
    const root = remarkBtn.closest('[data-remark]');
    const rest = root ? root.querySelector('[data-remark-rest]') : null;
    if (rest) {
      const expanded = remarkBtn.getAttribute('aria-expanded') === 'true';
      rest.hidden = expanded;
      remarkBtn.setAttribute('aria-expanded', String(!expanded));
      remarkBtn.textContent = expanded ? 'показати більше' : 'згорнути';
    }
  }
  const trigger = event.target.closest ? event.target.closest('.sd-trigger') : null;
  document.querySelectorAll('.sd-trigger.is-open').forEach(el => {
    if (el !== trigger) el.classList.remove('is-open');
  });
  if (trigger) {
    const opened = trigger.classList.toggle('is-open');
    if (opened) positionStageTooltip(trigger);
    else trigger.blur();
  }
});

// Копіювання виділеного фрагмента: у буфер іде лише оригінальний текст.
document.addEventListener('copy', (event) => {
  if (event.target && event.target.closest && event.target.closest('input, textarea, [contenteditable="true"]')) return;
  const original = selectedLibrettoOriginalText();
  if (!original || !event.clipboardData) return;
  event.clipboardData.setData('text/plain', original);
  event.preventDefault();
});

export function showIpaHintByButton(btn) {
  if (!btn) return;
  const id = btn.dataset.ipaHintToggle;
  const panel = id ? document.getElementById(id) : null;
  if (!panel) return;
  panel.classList.remove('hidden');
  btn.setAttribute('aria-expanded', 'true');
}
export function hideIpaHintByButton(btn) {
  if (!btn) return;
  const id = btn.dataset.ipaHintToggle;
  const panel = id ? document.getElementById(id) : null;
  if (panel) panel.classList.add('hidden');
  btn.setAttribute('aria-expanded', 'false');
}
export function hideAllIpaHints() {
  document.querySelectorAll('[id^="ipa-hint-"]').forEach(el => el.classList.add('hidden'));
  document.querySelectorAll('[data-ipa-hint-toggle]').forEach(btn => btn.setAttribute('aria-expanded', 'false'));
}
export function supportsIpaHover() {
  return window.matchMedia && window.matchMedia('(hover: hover) and (pointer: fine)').matches;
}

document.addEventListener('mouseover', (event) => {
  if (!supportsIpaHover()) return;
  const root = event.target.closest ? event.target.closest('[data-ipa-hint-root]') : null;
  if (!root) return;
  const from = event.relatedTarget;
  if (from && root.contains(from)) return;
  const btn = root.querySelector('[data-ipa-hint-toggle]');
  showIpaHintByButton(btn);
});
document.addEventListener('mouseout', (event) => {
  if (!supportsIpaHover()) return;
  const root = event.target.closest ? event.target.closest('[data-ipa-hint-root]') : null;
  if (!root) return;
  const to = event.relatedTarget;
  if (to && root.contains(to)) return;
  const btn = root.querySelector('[data-ipa-hint-toggle]');
  if (document.activeElement === btn) return;
  hideIpaHintByButton(btn);
});
document.addEventListener('focusin', (event) => {
  const btn = event.target.closest ? event.target.closest('[data-ipa-hint-toggle]') : null;
  if (btn) showIpaHintByButton(btn);
});
document.addEventListener('focusout', (event) => {
  const btn = event.target.closest ? event.target.closest('[data-ipa-hint-toggle]') : null;
  if (btn) hideIpaHintByButton(btn);
});

// Окремі кнопки «⧉» копіюють переклад рядка або слова.
document.addEventListener('click', (event) => {
  const factBtn = event.target.closest ? event.target.closest('[data-word-fact-toggle]') : null;
  if (factBtn) {
    event.preventDefault();
    event.stopPropagation();
    const id = factBtn.dataset.wordFactToggle;
    const panel = id ? document.getElementById(id) : null;
    if (!panel) return;
    const willShow = !panel.classList.contains('is-open');
    panel.classList.toggle('is-open', willShow);
    panel.setAttribute('aria-hidden', String(!willShow));
    if (willShow) panel.removeAttribute('inert');
    else panel.setAttribute('inert', '');
    factBtn.setAttribute('aria-expanded', String(willShow));
    return;
  }
  const ipaHintBtn = event.target.closest ? event.target.closest('[data-ipa-hint-toggle]') : null;
  if (ipaHintBtn) {
    event.preventDefault();
    event.stopPropagation();
    const id = ipaHintBtn.dataset.ipaHintToggle;
    const panel = id ? document.getElementById(id) : null;
    if (!panel) return;
    const willShow = panel.classList.contains('hidden');
    hideAllIpaHints();
    if (willShow) {
      panel.classList.remove('hidden');
      ipaHintBtn.setAttribute('aria-expanded', 'true');
    }
    return;
  }
  if (!event.target.closest || !event.target.closest('[data-ipa-hint-root]')) {
    hideAllIpaHints();
  }
  const button = event.target.closest ? event.target.closest('[data-copy-value]') : null;
  if (!button) return;
  event.preventDefault();
  event.stopPropagation();
  copyPlainText(button.dataset.copyValue || '');
});

// Потрійний клік (або потрійний тап) по перекладу рядка виділяє лише текст
// у лапках «…», без самих лапок — його зручно скопіювати звичним ⌘C/Ctrl+C.
document.addEventListener('click', (event) => {
  if (event.detail !== 3) return;
  const el = event.target && event.target.closest ? event.target.closest('.line-translation') : null;
  if (!el) return;
  const textNode = el.firstChild;
  if (!textNode || textNode.nodeType !== Node.TEXT_NODE) return;
  const raw = textNode.nodeValue || '';
  const close = raw.lastIndexOf('»');
  if (!raw.startsWith('«') || close !== raw.length - 1 || close <= 1) return;
  const range = document.createRange();
  range.setStart(textNode, 1);
  range.setEnd(textNode, close);
  const selection = window.getSelection();
  if (!selection) return;
  selection.removeAllRanges();
  selection.addRange(range);
  event.preventDefault();
});
// Дрібні підказки (IPA, переклад ремарки) закриваються першими.
// Якщо відкритої підказки немає, Esc передається глобальному обробнику
// навігації в app.js, який поводиться як системний «назад».
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
  const openFact = document.querySelector('[id^="word-fact-"].is-open');
  if (openFact) {
    event.preventDefault();
    openFact.classList.remove('is-open');
    openFact.setAttribute('aria-hidden', 'true');
    openFact.setAttribute('inert', '');
    const factBtn = document.querySelector(`[data-word-fact-toggle="${openFact.id}"]`);
    if (factBtn) factBtn.setAttribute('aria-expanded', 'false');
    return;
  }
  const openIpaHint = document.querySelector('[id^="ipa-hint-"]:not(.hidden)');
  if (openIpaHint) {
    event.preventDefault();
    hideAllIpaHints();
    return;
  }
  const openStageTooltip = document.querySelector('.sd-trigger.is-open');
  if (openStageTooltip) {
    event.preventDefault();
    document.querySelectorAll('.sd-trigger.is-open').forEach(el => el.classList.remove('is-open'));
    if (document.activeElement && document.activeElement.classList.contains('sd-trigger')) {
      document.activeElement.blur();
    }
  }
});
window.addEventListener('resize', positionOpenStageTooltips);

// Відкрита картка слова: стрілки ←/→ переводять до попереднього/наступного слова.
// Не втручаємось у поля вводу, виділення тексту й комбінації з модифікаторами.
document.addEventListener('keydown', (event) => {
  if (event.defaultPrevented || event.isComposing) return;
  if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
  if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
  if (!isDesktopViewport() || state.activeWordFlatIndex === null) return;
  const root = document.getElementById('desktop-word-inspector-root');
  if (!root || root.classList.contains('hidden')) return;
  const target = event.target;
  if (target && target.closest && target.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"], [role="textbox"]')) return;
  const total = getFlattenedSceneWords(getSelectedScene()).length;
  const next = state.activeWordFlatIndex + (event.key === 'ArrowRight' ? 1 : -1);
  if (next < 0 || next >= total) return;
  event.preventDefault();
  selectWordOptimized(next, { record: 'replace' });
});

let readerSceneNavBusy = false;

/** Стрілки ←/→ без відкритої картки слова перемикають номери (сцени) читалки. */
async function navigateReaderSceneByArrow(direction) {
  if (readerSceneNavBusy) return;
  const work = getSelectedOpera();
  if (!work) return;
  readerSceneNavBusy = true;
  try {
    if (state.catalogSection === 'chamber') {
      await moveChamberScene(work, direction);
      return;
    }
    const scene = getSelectedScene();
    if (!scene) return;
    const nav = getOperaSceneNav(work, scene.id);
    const target = direction < 0 ? nav.prev : nav.next;
    if (!target) return;
    await openScene(state.selectedOperaId, target.id);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  } finally {
    readerSceneNavBusy = false;
  }
}

document.addEventListener('keydown', (event) => {
  if (event.defaultPrevented || event.isComposing) return;
  if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
  const target = event.target;
  if (target && target.closest && target.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"], [role="textbox"]')) return;
  // Shift + ←/→ перемикає обсяг навігації камерної читалки: усі ↔ вибрані.
  // Cmd/Ctrl + ←/→ не чіпаємо: у браузерах це «назад/вперед».
  if (event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) {
    if (event.repeat || !isDesktopViewport()) return;
    if (state.screen === 'catalog' || state.screen === 'home') return;
    if (state.catalogSection !== 'chamber' || state.activeWordFlatIndex !== null) return;
    if (window.getSelection && String(window.getSelection()).length > 0) return;
    event.preventDefault();
    toggleChamberScope();
    return;
  }
  if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
  if (!isDesktopViewport()) return;
  if (state.screen === 'catalog' || state.screen === 'home') return;
  if (state.activeWordFlatIndex !== null) return; // там стрілки перемикають слова
  const root = document.getElementById('desktop-word-inspector-root');
  if (root && !root.classList.contains('hidden')) return;
  event.preventDefault();
  navigateReaderSceneByArrow(event.key === 'ArrowRight' ? 1 : -1);
});

// Робоча колонка: Ctrl/Cmd+\ ховає й показує список дій/сцен.
document.addEventListener('keydown', (event) => {
  if (event.key !== '\\' || event.defaultPrevented || event.isComposing) return;
  if (!(event.metaKey || event.ctrlKey) || event.altKey) return;
  if (state.screen === 'catalog' || state.screen === 'home' || !isDesktopViewport()) return;
  event.preventDefault();
  toggleWorkspacePanel({ source: 'shortcut' });
});

// Верхня панель звичайного вигляду статична: у потоці йде з контентом при прокручуванні вниз.
// При виразному жесті вгору (флік або >=160px одним рухом) повертається компактним липким
// рядком; при прокручуванні вниз знову згортається. Горизонтальний свайп між сценами
// панель не викликає.
// Панель «← Звичайний вигляд» у режимі читання — теж частина потоку, але спочатку згорнута:
// її витягують пальцем зверху вниз, і вона розкривається над текстом, зсуваючи його вниз.
// Після розкриття вона природно іде з контентом при прокручуванні, як і була раніше.
const STICKY_PANEL_SELECTOR = '.mobile-reader-sticky';
const STICKY_TOP_SHOW = 72;
const STICKY_TOP_HIDE = 104;
const STICKY_UP_REVEAL = 160;
const STICKY_FLICK_V = 0.8; // px/ms
const STICKY_FLICK_MIN = 48;
const STICKY_DOWN_HIDE = 40;

function getReaderBar() {
  return document.querySelector('.reader-mode-bar');
}

function revealReaderBar() {
  readerBarRevealed = true;
  const bar = getReaderBar();
  if (!bar) return;
  const wasRevealed = bar.classList.contains('is-revealed');
  bar.classList.remove('is-pulling');
  bar.style.removeProperty('--reader-bar-pull');
  bar.classList.add('is-revealed');
  if (wasRevealed) return;
  // Панель у потоці зсуває контент: заздалегідь змонтовані сусідні сцени мали стару
  // вертикальну позицію, тож прибираємо їх і даємо змонтувати заново вже під панеллю.
  const readerRoot = bar.closest('.reader-mode');
  if (readerRoot) {
    dropWarmScenePanels(readerRoot);
    scheduleReaderNeighborWarmup();
  }
}

function hideReaderBar() {
  readerBarRevealed = false;
  const bar = getReaderBar();
  if (!bar) return;
  bar.classList.remove('is-revealed', 'is-pulling');
  bar.style.removeProperty('--reader-bar-pull');
}

const STICKY_EXPAND_MS = 240;
let stickyExpandRaf = 0;
let stickyExpandPanel = null;

function clearStickyExpandStyles(panel) {
  if (!panel) return;
  panel.style.removeProperty('height');
  panel.style.removeProperty('overflow');
  panel.style.removeProperty('transform');
  panel.style.removeProperty('transition');
  panel.querySelectorAll('.reader-sticky-extra').forEach(el => el.style.removeProperty('opacity'));
}

function cancelStickyExpand() {
  const hadExpand = Boolean(stickyExpandRaf || stickyExpandPanel);
  if (stickyExpandRaf) cancelAnimationFrame(stickyExpandRaf);
  stickyExpandRaf = 0;
  const panel = stickyExpandPanel;
  stickyExpandPanel = null;
  if (hadExpand) document.documentElement.classList.remove('is-sticky-expanding');
  clearStickyExpandStyles(panel);
}

/**
 * Повертає компактній панелі повний вигляд біля верху сторінки: висота
 * розкривається, а додаткові перемикачі проявляються плавно, без стрибка
 * контенту. Ведемо покадрово через rAF, бо Safari зупиняє CSS-переходи під
 * час інерційної прокрутки.
 */
function expandStickyPanel(panel) {
  cancelStickyExpand();
  const first = panel.getBoundingClientRect();
  panel.classList.remove('is-hidden', 'is-compact');
  panel.inert = false;
  panel.removeAttribute('aria-hidden');
  const last = panel.getBoundingClientRect();
  const fromHeight = first.height;
  const toHeight = last.height;
  const deltaY = first.top - last.top;
  const extras = Array.from(panel.querySelectorAll('.reader-sticky-extra'));
  if (prefersReducedMotionNow() || (Math.abs(toHeight - fromHeight) < 0.5 && Math.abs(deltaY) < 0.5)) {
    clearStickyExpandStyles(panel);
    return;
  }
  stickyExpandPanel = panel;
  document.documentElement.classList.add('is-sticky-expanding');
  panel.style.transition = 'none';
  panel.style.overflow = 'hidden';
  panel.style.height = `${fromHeight}px`;
  if (Math.abs(deltaY) >= 0.5) panel.style.transform = `translateY(${deltaY}px)`;
  extras.forEach(el => { el.style.opacity = '0'; });
  let startedAt = 0;
  const step = (now) => {
    if (!startedAt) startedAt = now;
    const t = Math.min(1, (now - startedAt) / STICKY_EXPAND_MS);
    const eased = cubicBezierAt(BAR_BEZIER, t);
    panel.style.height = `${(fromHeight + (toHeight - fromHeight) * eased).toFixed(2)}px`;
    if (Math.abs(deltaY) >= 0.5) panel.style.transform = `translateY(${(deltaY * (1 - eased)).toFixed(2)}px)`;
    extras.forEach(el => { el.style.opacity = String(eased); });
    if (t < 1) {
      stickyExpandRaf = requestAnimationFrame(step);
      return;
    }
    stickyExpandRaf = 0;
    stickyExpandPanel = null;
    document.documentElement.classList.remove('is-sticky-expanding');
    clearStickyExpandStyles(panel);
  };
  stickyExpandRaf = requestAnimationFrame(step);
}

function resetStickyPanel(panel, { animate = false, keepActiveMorph = false } = {}) {
  if (keepActiveMorph && stickyExpandPanel === panel && stickyExpandRaf) return;
  const wasShownCompact = panel.classList.contains('is-compact') && !panel.classList.contains('is-hidden');
  if (animate && wasShownCompact) {
    expandStickyPanel(panel);
    return;
  }
  cancelStickyExpand();
  panel.classList.remove('is-hidden', 'is-compact');
  panel.inert = false;
  panel.removeAttribute('aria-hidden');
}

function revealStickyPanel(panel) {
  cancelStickyExpand();
  panel.classList.add('is-compact');
  panel.classList.remove('is-hidden');
  panel.inert = false;
  panel.removeAttribute('aria-hidden');
}

function hideStickyPanel(panel) {
  cancelStickyExpand();
  panel.classList.add('is-compact', 'is-hidden');
  panel.inert = true;
  panel.setAttribute('aria-hidden', 'true');
}

function isStickyPanelShown(panel) {
  return panel.classList.contains('is-compact') && !panel.classList.contains('is-hidden');
}

/** Скидає панелі до типового стану після render(). */
export function syncMobileSticky() {
  horizontalSceneGestureActive = false;
  document.querySelectorAll(STICKY_PANEL_SELECTOR).forEach(resetStickyPanel);
  // Стан витягнутої панелі читання зберігаємо між повторними render() у межах режиму.
  const bar = getReaderBar();
  if (bar) {
    bar.classList.remove('is-pulling');
    bar.style.removeProperty('--reader-bar-pull');
    bar.classList.toggle('is-revealed', readerBarRevealed);
  }
}

// Клавіатурний фокус на схованій кнопці теж витягує панель — жодних недосяжних дій.
document.addEventListener('focusin', (e) => {
  const bar = e.target && e.target.closest ? e.target.closest('.reader-mode-bar') : null;
  if (bar && !bar.classList.contains('is-revealed')) revealReaderBar();
});

(function bindMobileStickyHeaderAutoHide() {
  let lastY = window.scrollY || 0;
  let lastT = performance.now();
  let up = 0, down = 0, ticking = false;
  window.addEventListener('resize', () => { lastY = window.scrollY || 0; syncMobileSticky(); });
  window.addEventListener('scroll', () => {
    if (ticking) return;
    ticking = true;
    requestAnimationFrame(() => {
      ticking = false;
      if (isDesktopViewport()) return;
      const panels = Array.from(document.querySelectorAll(STICKY_PANEL_SELECTOR));
      const y = window.scrollY || 0;
      const now = performance.now();
      if (!panels.length || document.body.classList.contains('sheet-open')) { lastY = y; lastT = now; up = down = 0; return; }
      // Свайп між сценами (і короткий хвіст після нього) не рахуємо як скрол угору.
      if (activeSceneTurn || horizontalSceneGestureActive || now - horizontalSceneGestureAt < 350) {
        lastY = y; lastT = now; up = down = 0;
        return;
      }
      const dy = y - lastY;
      const dt = now - lastT;
      lastY = y;
      lastT = now;
      if (dt > 250) up = down = 0; // пауза перериває жест
      const shown = panels.some(isStickyPanelShown);
      if (y <= (shown ? STICKY_TOP_SHOW : STICKY_TOP_HIDE)) {
        panels.forEach(panel => resetStickyPanel(panel, { animate: shown, keepActiveMorph: true }));
        up = down = 0;
        return;
      }
      if (dy > 0) {
        up = 0;
        down += dy;
        if (shown && down >= STICKY_DOWN_HIDE) panels.forEach(hideStickyPanel);
        return;
      }
      if (dy < 0) {
        down = 0;
        up += -dy;
        const flick = (-dy / Math.max(dt, 1)) >= STICKY_FLICK_V && up >= STICKY_FLICK_MIN;
        if (!shown && (up >= STICKY_UP_REVEAL || flick)) {
          panels.forEach(revealStickyPanel);
          up = down = 0;
        }
      }
    });
  }, { passive: true });
})();

// Компактна панель читалки на десктопі: шапка читалки лежить у потоці й зникає разом
// із контентом при прокручуванні вниз. Смуга з контекстом сцени та сусідніми номерами
// з'являється зверху, коли прокрутити вгору, і далі лишається статично, поки сторінка
// прокручена нижче шапки; на самому верху вона зникає, бо там уже видно шапку.
let desktopReaderBarRevealed = false;
let desktopReaderBarProgress = 0; // 0 — схована, 1 — повністю видима
let desktopReaderBarRaf = 0;
let desktopReaderBarHeight = 0;

function getDesktopReaderBar() {
  return document.querySelector('[data-desktop-reader-bar]');
}

function prefersReducedMotionNow() {
  return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
}

// Та сама крива, що й у бокової панелі: cubic-bezier(0.22, 1, 0.36, 1).
const BAR_BEZIER = [0.22, 1, 0.36, 1];

function cubicBezierAt(bezier, x) {
  const [x1, y1, x2, y2] = bezier;
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  let lo = 0, hi = 1, t = x;
  for (let i = 0; i < 8; i++) {
    t = (lo + hi) / 2;
    const mt = 1 - t;
    const bx = 3 * mt * mt * t * x1 + 3 * mt * t * t * x2 + t * t * t;
    if (bx < x) lo = t; else hi = t;
  }
  const mt = 1 - t;
  return 3 * mt * mt * t * y1 + 3 * mt * t * t * y2 + t * t * t;
}

function applyDesktopReaderBarProgress(bar, progress) {
  const clamped = Math.max(0, Math.min(1, progress));
  bar.style.transform = `translateY(${(-110 * (1 - clamped)).toFixed(2)}%)`;
  bar.style.opacity = clamped.toFixed(3);
  bar.style.visibility = clamped > 0 ? 'visible' : 'hidden';
  bar.style.pointerEvents = clamped > 0.5 ? 'auto' : 'none';
  // Картка слова зсувається рівно на стільки, на скільки смуга закриває верх.
  document.documentElement.style.setProperty('--desktop-reader-bar-shift', `${(desktopReaderBarHeight * clamped).toFixed(1)}px`);
}

function setDesktopReaderBarRevealed(revealed) {
  desktopReaderBarRevealed = revealed;
  const bar = getDesktopReaderBar();
  if (!bar) return;
  bar.classList.toggle('is-revealed', revealed);
  bar.inert = !revealed;
  bar.setAttribute('aria-hidden', revealed ? 'false' : 'true');
  desktopReaderBarHeight = bar.offsetHeight || 0;
  window.cancelAnimationFrame(desktopReaderBarRaf);
  const target = revealed ? 1 : 0;
  const from = desktopReaderBarProgress;
  if (prefersReducedMotionNow() || from === target) {
    desktopReaderBarProgress = target;
    applyDesktopReaderBarProgress(bar, target);
    return;
  }
  // Під час інерційної прокрутки Safari і CSS-переходи, і Web Animations
  // призупиняє, тому ведемо рух покадрово через rAF. Смуга лежить на
  // власному шарі (will-change нижче), тож зміна transform/opacity дешева.
  const duration = 280;
  const start = performance.now();
  const step = (now) => {
    const t = Math.min(1, (now - start) / duration);
    desktopReaderBarProgress = from + (target - from) * cubicBezierAt(BAR_BEZIER, t);
    applyDesktopReaderBarProgress(bar, desktopReaderBarProgress);
    if (t < 1) {
      desktopReaderBarRaf = requestAnimationFrame(step);
    } else {
      desktopReaderBarProgress = target;
      applyDesktopReaderBarProgress(bar, target);
    }
  };
  desktopReaderBarRaf = requestAnimationFrame(step);
}

/**
 * Смуга з'являється не при прокручуванні вниз, а коли користувач прокручує вгору,
 * і далі лишається зверху (статично), поки сторінка прокручена нижче шапки.
 * На самому верху вона зникає, бо там уже видно шапку з логотипом.
 */
export function syncDesktopReaderBar() {
  const bar = getDesktopReaderBar();
  if (!bar) {
    desktopReaderBarRevealed = false;
    desktopReaderBarProgress = 0;
    window.cancelAnimationFrame(desktopReaderBarRaf);
    document.documentElement.style.setProperty('--desktop-reader-bar-shift', '0px');
    return;
  }
  const canShow = isDesktopViewport()
    && state.screen !== 'catalog'
    && state.screen !== 'home'
    && (window.scrollY || 0) > STICKY_TOP_SHOW;
  setDesktopReaderBarRevealed(desktopReaderBarRevealed && canShow);
}

(function bindDesktopReaderBarVisibility() {
  let lastY = window.scrollY || 0;
  let lastT = performance.now();
  let up = 0;
  let ticking = false;
  window.addEventListener('resize', () => {
    lastY = window.scrollY || 0;
    up = 0;
    syncDesktopReaderBar();
  });
  window.addEventListener('scroll', () => {
    if (ticking) return;
    ticking = true;
    requestAnimationFrame(() => {
      ticking = false;
      if (!isDesktopViewport()) return;
      if (state.screen === 'catalog' || state.screen === 'home') return;
      if (!getDesktopReaderBar()) return;
      const y = window.scrollY || 0;
      const now = performance.now();
      if (document.body.classList.contains('sheet-open')) { lastY = y; lastT = now; up = 0; return; }
      const dy = y - lastY;
      const dt = now - lastT;
      lastY = y;
      lastT = now;
      if (dt > 250) up = 0; // пауза перериває жест
      if (y <= STICKY_TOP_SHOW) {
        up = 0;
        if (desktopReaderBarRevealed) setDesktopReaderBarRevealed(false);
        return;
      }
      if (desktopReaderBarRevealed) return; // далі смуга статична
      // Униз — не показуємо. Угору — лише при виразному жесті (флік або >=160px),
      // як у мобільної панелі, щоб випадковий рух пальця не викликав смугу.
      if (dy > 0) { up = 0; return; }
      if (dy < 0) {
        up += -dy;
        const flick = (-dy / Math.max(dt, 1)) >= STICKY_FLICK_V && up >= STICKY_FLICK_MIN;
        if (up >= STICKY_UP_REVEAL || flick) {
          up = 0;
          setDesktopReaderBarRevealed(true);
        }
      }
    });
  }, { passive: true });
})();

// Не залишаємо звук грати, коли вкладку приховано або закрито.
