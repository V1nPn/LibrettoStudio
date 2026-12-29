/**
 * Локальне сховище модулів (IndexedDB).
 *
 * Тут зберігаються лише імпортовані користувачем .md-модулі. Вони не
 * записуються в data/catalog.json, не комітяться в git і не надсилаються
 * на сервер. Кожен запис — один самодостатній файл-модуль.
 */

import { createIdbStore, requestToPromise } from './idb.js';

const DB_NAME = 'libretto-studio-local';
const DB_VERSION = 1;
const STORE_NAME = 'modules';

const store = createIdbStore({
  name: DB_NAME,
  version: DB_VERSION,
  stores: STORE_NAME,
  upgrade(db) {
    if (!db.objectStoreNames.contains(STORE_NAME)) {
      db.createObjectStore(STORE_NAME, { keyPath: 'id' });
    }
  },
  messages: {
    unsupported: 'Цей браузер не підтримує IndexedDB для локальної бібліотеки.',
    open: 'Не вдалося відкрити локальне сховище.',
    blocked: 'Локальне сховище заблоковане іншою вкладкою.',
    transaction: 'Помилка локального сховища.',
    abort: 'Операцію локального сховища скасовано.'
  }
});

function runTransaction(mode, operation) {
  return store.runTransaction(mode, tx => requestToPromise(operation(tx.objectStore(STORE_NAME)), 'Помилка читання локального сховища.'));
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
