/**
 * Сховище завантажених публічних творів (IndexedDB).
 *
 * Публічний каталог лишається невеликим: під час завантаження твору в
 * IndexedDB кладемо знімок його метаданих і всі файли дій. Завдяки цьому
 * твір відкривається без інтернету, а видалення справді звільняє місце.
 *
 * Окрема база від `libretto-studio-local`: локальні .md-модулі та завантажені
 * публічні твори не змішуються і можуть видалятися незалежно.
 */

const DB_NAME = 'libretto-studio-downloads';
const DB_VERSION = 1;
const WORKS_STORE = 'works';
const ACTS_STORE = 'acts';
const WORK_ID_INDEX = 'workId';

let dbPromise = null;

function openDatabase() {
  if (typeof indexedDB === 'undefined') {
    return Promise.reject(new Error('Цей браузер не підтримує IndexedDB для завантажених творів.'));
  }
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    let request;
    try {
      request = indexedDB.open(DB_NAME, DB_VERSION);
    } catch (error) {
      reject(error);
      return;
    }
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(WORKS_STORE)) {
        db.createObjectStore(WORKS_STORE, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(ACTS_STORE)) {
        const store = db.createObjectStore(ACTS_STORE, { keyPath: 'key' });
        store.createIndex(WORK_ID_INDEX, 'workId', { unique: false });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Не вдалося відкрити сховище завантажень.'));
    request.onblocked = () => reject(new Error('Сховище завантажень заблоковане іншою вкладкою.'));
  }).catch(error => {
    dbPromise = null;
    throw error;
  });
  return dbPromise;
}

function requestAsPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Помилка читання сховища завантажень.'));
  });
}

function runTransaction(mode, operation) {
  return openDatabase().then(db => new Promise((resolve, reject) => {
    let result;
    let tx;
    try {
      tx = db.transaction([WORKS_STORE, ACTS_STORE], mode);
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error || new Error('Помилка сховища завантажень.'));
      tx.onabort = () => reject(tx.error || new Error('Операцію зі сховищем завантажень скасовано.'));
      Promise.resolve(operation(tx))
        .then(value => { result = value; })
        .catch(error => {
          try { tx.abort(); } catch (e) {}
          reject(error);
        });
    } catch (error) {
      reject(error);
    }
  }));
}

function actKey(workId, file) {
  return `${workId}::${file}`;
}

export async function listDownloadSummaries() {
  return runTransaction('readonly', async tx => {
    const works = await requestAsPromise(tx.objectStore(WORKS_STORE).getAll());
    return (works || [])
      .filter(item => item && typeof item.id === 'string')
      .sort((a, b) => (Number(b.downloadedAt) || 0) - (Number(a.downloadedAt) || 0));
  });
}

export async function getDownloadSummary(id) {
  if (!id) return null;
  return runTransaction('readonly', async tx => {
    const record = await requestAsPromise(tx.objectStore(WORKS_STORE).get(id));
    return record || null;
  });
}

export async function getDownloadedActData(workId, file) {
  if (!workId || !file) return null;
  return runTransaction('readonly', async tx => {
    const record = await requestAsPromise(tx.objectStore(ACTS_STORE).get(actKey(workId, file)));
    return record && record.data ? record.data : null;
  });
}

/**
 * Атомарно замінює збережений твір: спочатку прибирає старі файли дій,
 * потім кладе новий знімок метаданих і всі передані файли.
 */
export async function putDownloadedWork({ id, work, files, acts, bytes, signature, downloadedAt }) {
  if (!id || !work || !Array.isArray(files) || !Array.isArray(acts)) {
    throw new Error('Неповні дані для збереження завантаження.');
  }
  const now = Number(downloadedAt) || Date.now();
  const summary = {
    id,
    work,
    files: files.slice(),
    bytes: Number(bytes) || 0,
    signature: String(signature || ''),
    downloadedAt: now,
    updatedAt: now
  };
  await runTransaction('readwrite', async tx => {
    const works = tx.objectStore(WORKS_STORE);
    const actStore = tx.objectStore(ACTS_STORE);
    const oldKeys = await requestAsPromise(actStore.index(WORK_ID_INDEX).getAllKeys(IDBKeyRange.only(id)));
    (oldKeys || []).forEach(key => actStore.delete(key));
    works.put(summary);
    acts.forEach(({ file, data }) => {
      actStore.put({ key: actKey(id, file), workId: id, file, data });
    });
    return summary;
  });
  return summary;
}

export async function deleteDownloadedWork(id) {
  if (!id) return;
  await runTransaction('readwrite', async tx => {
    const works = tx.objectStore(WORKS_STORE);
    const actStore = tx.objectStore(ACTS_STORE);
    const oldKeys = await requestAsPromise(actStore.index(WORK_ID_INDEX).getAllKeys(IDBKeyRange.only(id)));
    (oldKeys || []).forEach(key => actStore.delete(key));
    works.delete(id);
  });
}
