import { state, persistUI } from './state.js';
import * as M from './main.js';
import { initNavHistory, finalizeNavBoot, requestBack } from './nav-history.js';

// Apply saved theme as soon as modules are ready (main.js exports applyTheme).
M.applyTheme(state.theme);

const VALID_SECTIONS = ['opera', 'chamber', 'arias', 'local'];
const VALID_PIECE_FILTERS = ['all', 'aria', 'recitative', 'ensemble'];

/** Відтворює збережений знімок екрана після кнопки/жесту «назад» або «вперед». */
async function restoreSnapshot(snap) {
  if (!snap) return;

  // Закриваємо картку слова, якщо повертаємося на екран без неї.
  if (state.activeWordFlatIndex !== null && snap.activeWordFlatIndex === null) {
    M.clearSelectedWordOptimized({ fromNav: true });
  }

  state.screen = ['home', 'catalog', 'scenes', 'reader'].includes(snap.screen) ? snap.screen : 'home';
  state.catalogSection = VALID_SECTIONS.includes(snap.catalogSection) ? snap.catalogSection : 'opera';
  state.selectedOperaId = snap.selectedOperaId || state.selectedOperaId;
  state.selectedSceneId = snap.selectedSceneId || '';
  state.selectedChamberId = snap.selectedChamberId || '';
  state.selectedChamberSceneId = snap.selectedChamberSceneId || '';
  state.selectedRoleId = snap.selectedRoleId || 'all';
  state.readMode = snap.readMode === 'role' ? 'role' : 'all';
  state.operaPieceFilter = VALID_PIECE_FILTERS.includes(snap.operaPieceFilter) ? snap.operaPieceFilter : 'all';
  if (snap.chamberTypeFilter) state.chamberTypeFilter = snap.chamberTypeFilter;
  state.chamberView = snap.chamberView === 'selection' ? 'selection' : 'numbers';
  state.chamberSelectionEnabled = !!snap.chamberSelectionEnabled;
  state.returnToArias = !!snap.returnToArias;
  state.returnToLocal = !!snap.returnToLocal;
  state.readerMode = !!snap.readerMode;
  state.pieceView = snap.pieceView ? { ...snap.pieceView } : null;
  state.activeWordFlatIndex = Number.isInteger(snap.activeWordFlatIndex) ? snap.activeWordFlatIndex : null;
  state.searchQuery = snap.searchQuery || '';
  state.ariaSearchQuery = snap.ariaSearchQuery || '';
  state.expandedAriaOperas = new Set(Array.isArray(snap.expandedAriaOperas) ? snap.expandedAriaOperas : []);
  state.expandedSceneNumberGroups = new Set(Array.isArray(snap.expandedSceneNumberGroups) ? snap.expandedSceneNumberGroups : []);
  state.pendingPieceScroll = null;
  state.pendingHighlightLineId = null;

  if (state.catalogSection === 'chamber' && state.chamberView === 'selection') {
    const chamberWork = M.getSelectedChamberWork();
    if (!chamberWork || M.getChamberSelectionIds(chamberWork.id).size === 0) state.chamberView = 'numbers';
  }

  state.currentLoadedAct = null;
  if (state.screen === 'scenes' || state.screen === 'reader') {
    const work = state.catalogSection === 'chamber' ? M.getSelectedChamberWork() : M.getSelectedOpera();
    const sceneId = state.catalogSection === 'chamber' ? state.selectedChamberSceneId : state.selectedSceneId;
    if (work && sceneId) {
      const loadPromise = M.ensureActLoaded(work, sceneId);
      const info = M.getSelectedActLoadInfo(work);
      if (loadPromise && info && info.status === 'loading') {
        persistUI();
        M.render();
      }
      if (loadPromise) state.currentLoadedAct = await loadPromise;
    }
  }

  persistUI();
  M.render();

  requestAnimationFrame(() => {
    window.scrollTo(0, Number(snap.scrollY) || 0);
    const reader = document.getElementById('desktop-reader');
    if (reader) reader.scrollTop = Number(snap.readerScrollTop) || 0;
  });
}

initNavHistory(restoreSnapshot, {
  // Останній «назад» на корені не викидає з застосунку: спершу підказка,
  // і лише повторний «назад» протягом короткого часу справді виходить.
  onRootBack: () => M.showToast('Натисніть «назад» ще раз, щоб вийти із застосунку')
});

// Єдина клавіша Esc: спершу закриває дрібні підказки (їх обробляє main.js),
// далі поводиться точно як системний «назад» — закриває накладку або
// повертає на попередній рівень. На головній сторінці нічого не робить.
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
  event.preventDefault();
  requestBack();
});

document.addEventListener('visibilitychange', () => {
  if (document.hidden) M.stopPronunciation();
});

async function boot() {
  await M.loadCatalog();
  await M.loadLocalModules();
  await M.loadDownloads();
  M.loadAudioManifest();
  M.pruneChamberState();

  if (state.returnToLocal) {
    const selectedWork = state.catalogSection === 'chamber'
      ? M.getWorkById(state.selectedChamberId)
      : M.getWorkById(state.selectedOperaId);
    if (!selectedWork || !M.isInLibrary(selectedWork)) state.returnToLocal = false;
  }

  // Хто залишив застосунок на каталозі опер, потрапляє на головну; читача повертаємо туди, де він зупинився.
  if (state.screen === 'home' || (state.screen === 'catalog' && state.catalogSection === 'opera')) {
    state.screen = 'home';
    M.render();
    return;
  }

  if (state.catalogSection === 'local') {
    state.screen = 'catalog';
    state.searchQuery = '';
    M.render();
    return;
  }

  if (state.catalogSection === 'chamber' && M.getChamberWorks().length === 0 && !state.returnToLocal) {
    state.catalogSection = 'opera';
    state.screen = 'catalog';
  }

  if (state.catalogSection === 'arias') {
    await M.openAriasCatalog();
    return;
  }

  if (state.catalogSection === 'chamber') {
    const work = M.getSelectedChamberWork();
    if (work) {
      state.selectedChamberId = work.id;
      const allSceneIds = M.getWorkSceneIds(work);
      const selection = M.getChamberSelectionIds(work.id);
      if (!selection.size) state.chamberView = 'numbers';
      const pool = state.chamberView === 'selection' ? M.getChamberSelectionNumbers(work) : M.getChamberNumbers(work);
      if (!allSceneIds.includes(state.selectedChamberSceneId) || (state.chamberView === 'selection' && !selection.has(state.selectedChamberSceneId))) {
        state.selectedChamberSceneId = pool[0] ? pool[0].id : (allSceneIds[0] || '');
      }
      state.currentLoadedAct = null;
      let loadPromise = null;
      if (state.selectedChamberSceneId) {
        loadPromise = M.ensureActLoaded(work, state.selectedChamberSceneId);
        const info = M.getSelectedActLoadInfo(work);
        if (loadPromise && info.status === 'loading') M.render();
      }
      if (loadPromise) state.currentLoadedAct = await loadPromise;
    }
  } else {
    const opera = M.getSelectedOpera();
    if (opera) {
      const allSceneIds = (opera.acts || []).flatMap(a => (a.scenes || []).map(s => s.id));
      if (!allSceneIds.includes(state.selectedSceneId)) {
        state.selectedSceneId = allSceneIds[0] || '';
      }
      state.currentLoadedAct = null;
      const selectedPromise = state.selectedSceneId ? M.ensureActLoaded(opera, state.selectedSceneId) : null;
      const allPromise = state.sceneSort === 'number'
        ? Promise.all((opera.acts || []).map(act => M.ensureActLoaded(opera, ((act.scenes || [])[0] || {}).id || '')))
        : null;
      const selectedInfo = state.selectedSceneId ? M.getSelectedActLoadInfo(opera) : null;
      const anyActLoading = (opera.acts || []).some(act => M.getActLoadInfo(opera, act).status === 'loading');
      if ((selectedPromise && selectedInfo && selectedInfo.status === 'loading') || (allPromise && anyActLoading)) {
        M.render();
      }
      if (selectedPromise) state.currentLoadedAct = await selectedPromise;
      if (allPromise) await allPromise;
    }
  }
  M.render();
}

window.addEventListener('DOMContentLoaded', async () => {
  try {
    await boot();
  } catch (error) {
    console.warn('Не вдалося завершити запуск застосунку:', error);
    try { M.render(); } catch (e) {}
  } finally {
    finalizeNavBoot();
  }
});
