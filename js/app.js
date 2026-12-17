import { state } from './state.js';
import * as M from './main.js';
import { initNavHistory } from './nav-history.js';

// Apply saved theme as soon as modules are ready (main.js exports applyTheme).
M.applyTheme(state.theme);

// Жест «назад» (і кнопка Back у браузері) повертає попередній крок додатка.
// Відновлення йде через ті самі дії, що й звичайна навігація, без нового запису в історії.
function restoreNavSnapshot(snap) {
  if (!snap) return;
  const opts = { record: 'none' };
  const chamber = snap.catalogSection === 'chamber';

  if (snap.chamberView === 'selection' || snap.chamberView === 'numbers') {
    state.chamberView = snap.chamberView;
  }
  if (typeof snap.selectedRoleId === 'string') state.selectedRoleId = snap.selectedRoleId;
  if (snap.readMode === 'role' || snap.readMode === 'all') state.readMode = snap.readMode;
  if (['all', 'aria', 'recitative', 'ensemble'].includes(snap.operaPieceFilter)) {
    state.operaPieceFilter = snap.operaPieceFilter;
  }

  (async () => {
    M.clearSelectedWordOptimized(opts);

    if (snap.screen === 'catalog') {
      if (chamber) M.openChamberCatalog(opts);
      else M.openOperaCatalog(opts);
      return;
    }

    if (snap.screen === 'scenes') {
      const workId = chamber ? (snap.selectedChamberId || M.getChamberWorks()[0]?.id) : (snap.selectedOperaId || M.getOperas()[0]?.id);
      if (!workId) return;
      if (chamber) await M.openChamberWork(workId, opts);
      else await M.openOpera(workId, opts);
      return;
    }

    const workId = chamber ? (snap.selectedChamberId || M.getChamberWorks()[0]?.id) : (snap.selectedOperaId || M.getOperas()[0]?.id);
    const sceneId = chamber ? snap.selectedChamberSceneId : snap.selectedSceneId;
    if (!workId) return;
    if (sceneId) await M.openScene(workId, sceneId, opts);
    else if (chamber) await M.openChamberWork(workId, opts);
    else await M.openOpera(workId, opts);

    const wordIndex = Number.isInteger(snap.wordIndex) ? snap.wordIndex : null;
    if (wordIndex !== null) M.selectWordOptimized(wordIndex, opts);
  })().catch(() => {});
}

initNavHistory(restoreNavSnapshot);

document.addEventListener('visibilitychange', () => {
  if (document.hidden) M.stopPronunciation();
});

window.addEventListener('DOMContentLoaded', async () => {
  await M.loadCatalog();
  M.loadAudioManifest();
  M.pruneChamberState();

  if (state.catalogSection === 'chamber' && M.getChamberWorks().length === 0) {
    state.catalogSection = 'opera';
    state.screen = 'catalog';
  }

  if (state.catalogSection === 'chamber') {
    const work = M.getSelectedChamberWork();
    if (work) {
      state.selectedChamberId = work.id;
      const allSceneIds = M.getWorkSceneIds(work);
      const visible = M.getChamberVisibleNumbers(work);
      if (!allSceneIds.includes(state.selectedChamberSceneId) || (!state.showHidden && !visible.some(scene => scene.id === state.selectedChamberSceneId))) {
        state.selectedChamberSceneId = visible[0] ? visible[0].id : (allSceneIds[0] || '');
      }
      if (state.selectedChamberSceneId) {
        state.currentLoadedAct = await M.ensureActLoaded(work, state.selectedChamberSceneId);
      }
    }
  } else {
    const opera = M.getSelectedOpera();
    if (opera) {
      const allSceneIds = (opera.acts || []).flatMap(a => (a.scenes || []).map(s => s.id));
      if (!allSceneIds.includes(state.selectedSceneId)) {
        state.selectedSceneId = allSceneIds[0] || '';
      }
      if (state.selectedSceneId) {
        state.currentLoadedAct = await M.ensureActLoaded(opera, state.selectedSceneId);
      }
    }
  }
  M.render();
});
