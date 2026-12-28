import { state, loadJSON, saveJSON, persistUI } from './state.js';
import { THEMES } from './config.js';
import { pushOverlay, requestBack } from './nav-history.js';
import {
  escapeHTML, getWorkById, getOperas, getChamberWorks, isChamberWork, getLocalModuleEntries,
  getDownloadedEntries, isInLibrary,
  getOperaTitle, getOperaSubtitle, getOperaComposer, getActTitle, getSceneNumber, getSceneTitleDisplay,
  getRoleMeta, getRoleName, pluralUk, openOperaCatalog, openAriasCatalog, openChamberCatalog,
  openLocalCatalog, openScene, isDesktopViewport, renderThemeSwitcher, renderLabelModeSwitcher,
  bindThemeButtons, beginThemeTransition, applyTheme, syncThemeButtons, shouldSuppressHomeSettingsAnim
} from './main.js';

/**
 * Стартова сторінка: точка входу в застосунок.
 * Тут тільки навігація та «де я зупинився»; текст лібрето не чіпається.
 */
const RECENT_KEY = 'libretto_studio_recent_v1';
const RECENT_LIMIT = 8;
const RECENT_PREVIEW = 2;
let settingsOpen = false;
let recentExpanded = false;

const ICONS = {
  curtain: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 4h16M5 4c1 7 0 12-1 16M19 4c-1 7 0 12 1 16M9 4c1 6 1 10 0 14M15 4c-1 6-1 10 0 14"/></svg>',
  note: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 18V5l10-2v13"/><circle cx="7" cy="18" r="2"/><circle cx="17" cy="16" r="2"/></svg>',
  mic: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/></svg>',
  file: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 3h7l4 4v14H7zM14 3v4h4"/></svg>',
  gear: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/></svg>',
  sun: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M4.9 19.1L7 17M17 7l2.1-2.1"/></svg>',
  moon: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5z"/></svg>',
  close: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>',
  arrow: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14M13 6l6 6-6 6"/></svg>',
  house: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 11l8-7 8 7v9H4zM10 20v-6h4v6"/></svg>'
};

export function getRecent() {
  const list = loadJSON(RECENT_KEY, []);
  if (!Array.isArray(list)) return [];
  const seenWorks = new Set();
  const recent = [];
  for (const entry of list) {
    if (!entry || !entry.workId || !entry.sceneId || seenWorks.has(entry.workId)) continue;
    const work = getWorkById(entry.workId);
    if (!work) continue;
    // Якщо каталог уже має перелік сцен, перевіряємо, що збережена сцена ще існує
    // (локальний модуль могли переімпортувати або відредагувати).
    const hasSceneIndex = (work.acts || []).some(act => (act.scenes || []).length > 0);
    if (hasSceneIndex && !findScene(work, entry.sceneId).scene) continue;
    seenWorks.add(entry.workId);
    recent.push(entry);
  }
  return recent.slice(0, RECENT_LIMIT);
}

/**
 * Викликається після успішного відкриття сцени (opera або chamber).
 * Один твір — один запис: перехід між сценами/діями оновлює його,
 * а не засмічує історію однаковою оперою.
 */
export function recordRecent(workId, sceneId) {
  if (!workId || !sceneId) return;
  const rest = getRecent().filter(e => e.workId !== workId);
  const entry = { workId, sceneId, at: Date.now() };
  const roleId = state.selectedRoleId;
  if (roleId && roleId !== 'all') entry.roleId = roleId;
  saveJSON(RECENT_KEY, [entry, ...rest].slice(0, RECENT_LIMIT));
}

function findScene(work, sceneId) {
  for (const act of (work && work.acts) || []) {
    const scene = (act.scenes || []).find(s => s && s.id === sceneId);
    if (scene) return { act, scene };
  }
  return { act: null, scene: null };
}

function sceneLabel(work, sceneId) {
  const { act, scene } = findScene(work, sceneId);
  if (!scene) return '';
  const number = getSceneNumber(scene);
  const title = getSceneTitleDisplay(scene);
  const place = [number, title].filter(Boolean).join('. ');
  const actTitle = act ? getActTitle(act) : '';
  return isChamberWork(work) ? place : [actTitle, place].filter(Boolean).join(' · ');
}

function roleLabel(work, roleId) {
  if (!roleId || roleId === 'all') return 'Усі партії';
  const role = getRoleMeta(work, roleId);
  return role ? getRoleName(role) : 'Усі партії';
}

/** Що саме продовжити: остання сцена, а якщо її немає — збережена позиція. */
export function continueTarget() {
  const last = getRecent()[0];
  if (last && getWorkById(last.workId)) return last;
  const chamber = state.catalogSection === 'chamber';
  const workId = chamber ? state.selectedChamberId : state.selectedOperaId;
  const sceneId = chamber ? state.selectedChamberSceneId : state.selectedSceneId;
  const work = workId ? getWorkById(workId) : null;
  if (work && sceneId && findScene(work, sceneId).scene) {
    return { workId, sceneId, at: 0, roleId: state.selectedRoleId, saved: true };
  }
  return null;
}

export function openHome() {
  settingsOpen = false;
  recentExpanded = false;
  state.screen = 'home';
  state.searchQuery = '';
  state.activeWordFlatIndex = null;
  persistUI();
}

async function openEntry(entry) {
  const work = getWorkById(entry.workId);
  if (!work) return;
  if (entry.roleId && getRoleMeta(work, entry.roleId)) state.selectedRoleId = entry.roleId;
  const fromLibrary = isInLibrary(work);
  state.returnToLocal = fromLibrary;
  state.screen = isDesktopViewport() ? 'scenes' : 'reader';
  await openScene(entry.workId, entry.sceneId, { fromLocal: fromLibrary });
}

function renderStage(target) {
  const empty = `
    <button type="button" class="home-stage" data-home-open="catalog">
      <span class="home-stage-label">Почати</span>
      <span class="home-stage-title">З чого почнемо?</span>
      <span class="home-stage-text">Оберіть оперу або вокальний цикл — текст, переклад і IPA будуть під рукою.</span>
      <span class="home-cta">Відкрити каталог ${ICONS.arrow}</span>
    </button>
  `;
  if (!target) return empty;
  const work = getWorkById(target.workId);
  if (!work) return empty;
  const roleChip = target.roleId && target.roleId !== 'all'
    ? `<span class="home-chip">${escapeHTML(roleLabel(work, target.roleId))}</span>`
    : '';
  return `
    <button type="button" class="home-stage" data-home-continue>
      <span class="home-stage-label">${target.saved ? 'Ви зупинилися тут' : 'Продовжити читання'}</span>
      <span class="home-stage-title">${escapeHTML(getOperaTitle(work))}</span>
      ${getOperaSubtitle(work) ? `<span class="home-stage-sub">${escapeHTML(getOperaSubtitle(work))} · ${escapeHTML(getOperaComposer(work))}</span>` : `<span class="home-stage-sub">${escapeHTML(getOperaComposer(work))}</span>`}
      <span class="home-stage-line">${escapeHTML(sceneLabel(work, target.sceneId))}</span>
      <span class="home-stage-row">
        ${roleChip}
        <span class="home-cta">Читати ${ICONS.arrow}</span>
      </span>
    </button>
  `;
}

/**
 * Історія для картки «Останні». Якщо головна картка вже показує останній
 * відкритий твір, прибираємо його дубль зі списку. Якщо резюме взято зі
 * збереженого стану (не з історії), відповідний рядок лишається.
 */
function getRecentEntries() {
  const recents = getRecent();
  const target = continueTarget();
  if (target && !target.saved) {
    return {
      entries: recents.filter(entry => !(entry.workId === target.workId && entry.sceneId === target.sceneId)),
      hasHistory: recents.length > 0
    };
  }
  return { entries: recents, hasHistory: recents.length > 0 };
}

function renderRecentCard() {
  const { entries, hasHistory } = getRecentEntries();
  // Історія не порожня, але весь вміст уже показано в головній картці — картка зайва.
  if (hasHistory && !entries.length) return '';
  const canCollapse = entries.length > RECENT_PREVIEW;
  const collapsed = canCollapse && !recentExpanded;
  const rows = entries.map((entry, idx) => {
    const work = getWorkById(entry.workId);
    if (!work) return '';
    return `
      <button type="button" class="home-opera-row home-recent-row" data-home-recent="${idx}"${collapsed && idx >= RECENT_PREVIEW ? ' hidden' : ''}>
        <span class="home-recent-body">
          <span class="home-row-title">${escapeHTML(getOperaTitle(work))}</span>
          <span class="home-recent-scene">${escapeHTML(sceneLabel(work, entry.sceneId))}</span>
          ${entry.roleId && entry.roleId !== 'all' ? `<span class="home-recent-role">${escapeHTML(roleLabel(work, entry.roleId))}</span>` : ''}
        </span>
      </button>
    `;
  }).join('');
  const toggle = canCollapse
    ? `<button type="button" class="home-link" data-home-recent-toggle aria-expanded="${recentExpanded}" aria-controls="home-recent-list">${recentExpanded ? 'Згорнути' : `Показати всі (${entries.length})`}</button>`
    : '';
  return `
    <section class="home-card home-recent-card" aria-labelledby="home-recent-title">
      <header class="home-sec-head">
        <h2 id="home-recent-title" class="home-h2">Останні</h2>
        ${toggle}
      </header>
      <div id="home-recent-list" class="home-recent-list">
        ${rows || '<p class="home-empty">Тут з’являться твори, які ви відкривали.</p>'}
      </div>
    </section>
  `;
}

function renderTiles() {
  const operas = getOperas().length;
  const chamber = getChamberWorks().length;
  const local = getLocalModuleEntries().length;
  const downloaded = getDownloadedEntries().length;
  const localMeta = `${local} ${pluralUk(local, 'локальний модуль', 'локальні модулі', 'локальних модулів')}`;
  const libraryMeta = downloaded
    ? `${downloaded} ${pluralUk(downloaded, 'завантаження', 'завантаження', 'завантажень')} · ${localMeta}`
    : (local ? localMeta : 'Локальні модулі Markdown');
  return `
    <div class="home-tiles">
      <button type="button" class="home-tile" data-home-open="operas">
        <span class="home-tile-icon">${ICONS.curtain}</span>
        <span class="home-tile-label">Опери</span>
        <span class="home-tile-meta">${operas} ${pluralUk(operas, 'опера', 'опери', 'опер')} · дії та сцени</span>
      </button>
      <button type="button" class="home-tile" data-home-open="chamber">
        <span class="home-tile-icon">${ICONS.mic}</span>
        <span class="home-tile-label">Камерний вокал</span>
        <span class="home-tile-meta">${chamber} ${pluralUk(chamber, 'твір', 'твори', 'творів')}</span>
      </button>
      <button type="button" class="home-tile home-tile-wide" data-home-open="local">
        <span class="home-tile-icon">${ICONS.file}</span>
        <span class="home-tile-label">Моя бібліотека</span>
        <span class="home-tile-meta">${libraryMeta}</span>
      </button>
    </div>
  `;
}

function renderSettingsPanel() {
  const noAnim = shouldSuppressHomeSettingsAnim() ? ' no-anim' : '';
  return `
    <section id="home-settings-panel" class="home-settings${noAnim} ${settingsOpen ? '' : 'hidden'}" data-home-settings aria-labelledby="home-settings-title">
      <header class="home-settings-head">
        <h2 id="home-settings-title" class="home-settings-title">Налаштування</h2>
        <button type="button" class="home-icon-btn home-settings-close" data-home-settings-close aria-label="Закрити налаштування">${ICONS.close}</button>
      </header>
      <div class="home-settings-body">
        <div class="home-settings-row" role="group" aria-labelledby="home-theme-label">
          <span id="home-theme-label" class="home-field-label">Тема</span>
          ${renderThemeSwitcher()}
        </div>
        <div class="home-settings-row" role="group" aria-labelledby="home-labels-label">
          <span id="home-labels-label" class="home-field-label">Підписи</span>
          ${renderLabelModeSwitcher()}
        </div>
        <p class="home-settings-hint">«Підписи» змінюють лише назви, ролі й номери. Текст лібрето не змінюється.</p>
      </div>
    </section>
  `;
}

function homeThemeButtonContent() {
  const isDark = state.theme === 'dark';
  const themeLabel = isDark ? 'Світла' : 'Темна';
  return { label: `Перемкнути на тему «${themeLabel}»`, icon: isDark ? ICONS.sun : ICONS.moon };
}

export function syncHomeThemeButton() {
  document.querySelectorAll('[data-home-theme]').forEach(btn => {
    const { label, icon } = homeThemeButtonContent();
    btn.setAttribute('aria-label', label);
    btn.setAttribute('title', label);
    btn.innerHTML = icon;
  });
}

function renderTopBar() {
  const { label, icon } = homeThemeButtonContent();
  return `
    <header class="home-bar">
      <h1 class="home-wordmark">${ICONS.curtain}<span>Libretto <em>Studio</em></span></h1>
      <div class="home-bar-actions">
        <button type="button" class="home-icon-btn" data-home-theme aria-label="${label}" title="${label}">${icon}</button>
        <button type="button" class="home-icon-btn ${settingsOpen ? 'is-active' : ''}" data-home-settings-toggle aria-controls="home-settings-panel" aria-expanded="${settingsOpen}" aria-label="Налаштування" title="Налаштування">${ICONS.gear}</button>
      </div>
      ${renderSettingsPanel()}
    </header>
  `;
}

export function renderHome() {
  return `
    <div class="home">
      ${renderTopBar()}
      <main class="home-grid">
        ${renderStage(continueTarget())}
        <div class="home-col-right">
          ${renderRecentCard()}
          ${renderTiles()}
        </div>
      </main>
    </div>
  `;
}

function setSettingsOpen(open, { focusToggle = false } = {}) {
  settingsOpen = !!open;
  const panel = document.querySelector('[data-home-settings]');
  if (panel) {
    panel.classList.toggle('hidden', !settingsOpen);
    // Наступне відкриття панелі знову має програвати анімацію появи.
    if (!settingsOpen) panel.classList.remove('no-anim');
  }
  document.querySelectorAll('[data-home-settings-toggle]').forEach(btn => {
    btn.setAttribute('aria-expanded', String(settingsOpen));
    btn.classList.toggle('is-active', settingsOpen);
  });
  if (focusToggle) document.querySelector('[data-home-settings-toggle]')?.focus({ preventScroll: true });
}

let settingsGlobalEventsBound = false;
function closeHomeSettings({ focusToggle = false } = {}) {
  setSettingsOpen(false, { focusToggle });
}

function homeSettingsVisible() {
  const panel = document.querySelector('[data-home-settings]');
  return settingsOpen && !!panel && !panel.classList.contains('hidden');
}

function openHomeSettings() {
  setSettingsOpen(true);
  pushOverlay(
    'home-settings',
    () => closeHomeSettings({ focusToggle: true }),
    homeSettingsVisible
  );
}

function bindSettingsGlobalEvents() {
  if (settingsGlobalEventsBound) return;
  settingsGlobalEventsBound = true;
  // Саме click (а не pointerdown): якщо клік припав на навігаційну кнопку,
  // вона спершу відкриє новий екран, а накладка закриється без гонки з history.back().
  document.addEventListener('click', (e) => {
    if (!settingsOpen || !document.querySelector('[data-home-settings]')) return;
    if (e.target instanceof Element && e.target.closest('[data-home-settings], [data-home-settings-toggle]')) return;
    if (!requestBack()) closeHomeSettings();
  });
}

export function bindHomeEvents() {
  document.querySelectorAll('[data-home-settings-toggle]').forEach(btn => {
    btn.addEventListener('click', (event) => {
      event.stopPropagation();
      if (settingsOpen) {
        if (!requestBack()) closeHomeSettings({ focusToggle: true });
      } else {
        openHomeSettings();
      }
    });
  });
  document.querySelectorAll('[data-home-settings-close]').forEach(btn => {
    btn.addEventListener('click', () => {
      if (!requestBack()) closeHomeSettings({ focusToggle: true });
    });
  });
  bindSettingsGlobalEvents();
  document.querySelectorAll('[data-home-theme]').forEach(btn => {
    btn.addEventListener('click', () => {
      const next = THEMES.find(t => t.id !== state.theme) || THEMES[0];
      state.theme = next.id;
      beginThemeTransition();
      applyTheme(state.theme);
      persistUI();
      syncThemeButtons();
    });
  });
  document.querySelectorAll('[data-home-continue]').forEach(btn => {
    btn.addEventListener('click', () => {
      const target = continueTarget();
      if (target) openEntry(target);
    });
  });
  document.querySelectorAll('[data-home-recent]').forEach(btn => {
    btn.addEventListener('click', () => {
      const entry = getRecentEntries().entries[Number(btn.dataset.homeRecent)];
      if (entry) openEntry(entry);
    });
  });
  document.querySelectorAll('[data-home-recent-toggle]').forEach(btn => {
    btn.addEventListener('click', () => {
      recentExpanded = !recentExpanded;
      const list = document.getElementById('home-recent-list');
      if (!list) return;
      const rows = list.querySelectorAll('[data-home-recent]');
      rows.forEach((row, idx) => {
        row.hidden = !recentExpanded && idx >= RECENT_PREVIEW;
      });
      btn.setAttribute('aria-expanded', String(recentExpanded));
      btn.textContent = recentExpanded ? 'Згорнути' : `Показати всі (${rows.length})`;
    });
  });
  document.querySelectorAll('[data-home-open]').forEach(btn => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.homeOpen;
      if (target === 'operas' || target === 'catalog') openOperaCatalog();
      else if (target === 'arias') openAriasCatalog();
      else if (target === 'chamber') openChamberCatalog();
      else if (target === 'local') openLocalCatalog();
    });
  });
  bindThemeButtons();
}
