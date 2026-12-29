/**
 * Спільна обгортка над IndexedDB для сховищ застосунку.
 *
 * Браузер (особливо Safari на iOS) може закрити з'єднання з базою, коли
 * вкладка йде у фон — наприклад, поки відкритий системний вибір файлу.
 * Тому кешоване з'єднання скидається за подіями `close`/`versionchange`,
 * а транзакція у разі помилки закритого з'єднання один раз повторюється
 * на свіжому з'єднанні.
 */

const MAX_ATTEMPTS = 2;

function isConnectionError(error) {
  if (!error) return false;
  if (error.name === 'InvalidStateError') return true;
  const message = String(error.message || '');
  return /database connection is (closing|closed)|connection is closing|connection to indexed database server lost|database is not open/i.test(message);
}

/**
 * Перетворює IDBRequest на Promise з власним текстом помилки.
 */
export function requestToPromise(request, errorMessage) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error(errorMessage || 'Помилка читання IndexedDB.'));
  });
}

export function createIdbStore({ name, version, stores, upgrade, messages = {} }) {
  const storeNames = Array.isArray(stores) ? stores.slice() : [stores];
  const fallbackMessages = {
    unsupported: 'Цей браузер не підтримує IndexedDB.',
    open: 'Не вдалося відкрити локальне сховище.',
    blocked: 'Локальне сховище заблоковане іншою вкладкою.',
    transaction: 'Помилка локального сховища.',
    abort: 'Операцію локального сховища скасовано.',
    ...messages
  };

  let dbPromise = null;
  let currentDb = null;
  let generation = 0;

  function invalidate(db) {
    if (db && currentDb && currentDb !== db) return;
    generation += 1;
    const stale = currentDb || db;
    currentDb = null;
    dbPromise = null;
    if (stale) {
      try { stale.close(); } catch (error) {}
    }
  }

  function openDatabase() {
    if (typeof indexedDB === 'undefined') {
      return Promise.reject(new Error(fallbackMessages.unsupported));
    }
    if (dbPromise) return dbPromise;
    const myGeneration = generation;
    dbPromise = new Promise((resolve, reject) => {
      let request;
      try {
        request = indexedDB.open(name, version);
      } catch (error) {
        reject(error);
        return;
      }
      request.onupgradeneeded = () => {
        if (typeof upgrade === 'function') upgrade(request.result);
      };
      request.onsuccess = () => {
        const db = request.result;
        if (myGeneration !== generation) {
          try { db.close(); } catch (error) {}
          reject(new Error('З’єднання зі сховищем застаріло.'));
          return;
        }
        currentDb = db;
        db.onclose = () => invalidate(db);
        db.onversionchange = () => {
          try { db.close(); } catch (error) {}
          invalidate(db);
        };
        resolve(db);
      };
      request.onerror = () => reject(request.error || new Error(fallbackMessages.open));
      request.onblocked = () => reject(new Error(fallbackMessages.blocked));
    }).catch(error => {
      if (myGeneration === generation) dbPromise = null;
      throw error;
    });
    return dbPromise;
  }

  function runOnce(mode, operation) {
    return openDatabase().then(db => new Promise((resolve, reject) => {
      let tx;
      try {
        tx = db.transaction(storeNames, mode);
      } catch (error) {
        reject(error);
        return;
      }
      let settled = false;
      let result;
      const fail = error => {
        if (settled) return;
        settled = true;
        try { tx.abort(); } catch (e) {}
        reject(error);
      };
      tx.oncomplete = () => {
        if (settled) return;
        settled = true;
        resolve(result);
      };
      tx.onerror = () => fail(tx.error || new Error(fallbackMessages.transaction));
      tx.onabort = () => fail(tx.error || new Error(fallbackMessages.abort));
      let operationResult;
      try {
        operationResult = operation(tx);
      } catch (error) {
        fail(error);
        return;
      }
      Promise.resolve(operationResult).then(
        value => { result = value; },
        error => fail(error || new Error(fallbackMessages.transaction))
      );
    }));
  }

  async function runTransaction(mode, operation) {
    let lastError;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      try {
        return await runOnce(mode, operation);
      } catch (error) {
        lastError = error;
        if (attempt < MAX_ATTEMPTS - 1 && isConnectionError(error)) {
          invalidate();
          continue;
        }
        throw error;
      }
    }
    throw lastError;
  }

  return { runTransaction };
}
