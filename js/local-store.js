/**
 * Локальне сховище модулів (IndexedDB).
 *
 * Тут зберігаються лише імпортовані користувачем .md-модулі. Вони не
 * записуються в data/catalog.json, не комітяться в git і не надсилаються
 * на сервер. Кожен запис — один самодостатній файл-модуль.
 */

const DB_NAME = 'libretto-studio-local';
const DB_VERSION = 1;
const STORE_NAME = 'modules';

let dbPromise = null;

function openDatabase() {
  if (typeof indexedDB === 'undefined') {
    return Promise.reject(new Error('Цей браузер не підтримує IndexedDB для локальної бібліотеки.'));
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
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'id' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Не вдалося відкрити локальне сховище.'));
    request.onblocked = () => reject(new Error('Локальне сховище заблоковане іншою вкладкою.'));
  }).catch(error => {
    dbPromise = null;
    throw error;
  });
  return dbPromise;
}

async function runTransaction(mode, operation) {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    let result;
    let tx;
    try {
      tx = db.transaction(STORE_NAME, mode);
    } catch (error) {
      reject(error);
      return;
    }
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error || new Error('Помилка локального сховища.'));
    tx.onabort = () => reject(tx.error || new Error('Операцію локального сховища скасовано.'));
    try {
      const store = tx.objectStore(STORE_NAME);
      const request = operation(store);
      if (request) {
        request.onsuccess = () => { result = request.result; };
        request.onerror = () => reject(request.error || new Error('Помилка читання локального сховища.'));
      }
    } catch (error) {
      reject(error);
    }
  });
}

export async function listLocalModuleRecords() {
  const records = await runTransaction('readonly', store => store.getAll());
  return (records || [])
    .filter(record => record && typeof record.id === 'string' && typeof record.source === 'string')
    .sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0));
}

export async function getLocalModuleRecord(id) {
  if (!id) return null;
  const record = await runTransaction('readonly', store => store.get(id));
  return record || null;
}

export async function putLocalModuleRecord(record) {
  const next = {
    ...record,
    id: String(record.id || ''),
    fileName: String(record.fileName || ''),
    source: String(record.source || ''),
    importedAt: Number(record.importedAt) || Date.now(),
    updatedAt: Number(record.updatedAt) || Date.now()
  };
  await runTransaction('readwrite', store => store.put(next));
  return next;
}

export async function deleteLocalModuleRecord(id) {
  if (!id) return;
  await runTransaction('readwrite', store => store.delete(id));
}
