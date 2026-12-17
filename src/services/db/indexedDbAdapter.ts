export const DB_COLLECTIONS = [
  'users',
  'channels',
  'videos',
  'video_analyses',
  'channel_audits',
  'video_comparisons',
  'improvement_history',
  'actual_performance',
  'reports',
  'settings',
] as const;

export type CollectionName = (typeof DB_COLLECTIONS)[number];

const DB_NAME = 'nova_youtube_ai_local';
const DB_VERSION = 1;

export interface BaseRecord {
  id: string;
  ownerId: string;
  createdAt: string;
  updatedAt: string;
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB is unavailable in this environment.'));
      return;
    }

    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      for (const name of DB_COLLECTIONS) {
        if (!db.objectStoreNames.contains(name)) {
          const store = db.createObjectStore(name, { keyPath: 'id' });
          store.createIndex('ownerId', 'ownerId', { unique: false });
        }
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Failed to open IndexedDB.'));
  });
}

export async function idbPut<T extends BaseRecord>(
  collection: CollectionName,
  record: T
): Promise<T> {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(collection, 'readwrite');
    const store = tx.objectStore(collection);
    const req = store.put(record);
    req.onsuccess = () => resolve(record);
    req.onerror = () => reject(req.error || new Error(`Failed to write to ${collection}.`));
    tx.oncomplete = () => db.close();
  });
}

export async function idbGet<T extends BaseRecord>(
  collection: CollectionName,
  id: string,
  ownerId: string
): Promise<T | null> {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(collection, 'readonly');
    const store = tx.objectStore(collection);
    const req = store.get(id);
    req.onsuccess = () => {
      const res = req.result as T | undefined;
      if (!res || res.ownerId !== ownerId) {
        resolve(null);
        return;
      }
      resolve(res);
    };
    req.onerror = () => reject(req.error || new Error(`Failed to read from ${collection}.`));
    tx.oncomplete = () => db.close();
  });
}

export async function idbListByOwner<T extends BaseRecord>(
  collection: CollectionName,
  ownerId: string
): Promise<T[]> {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(collection, 'readonly');
    const store = tx.objectStore(collection);
    const index = store.index('ownerId');
    const req = index.getAll(IDBKeyRange.only(ownerId));
    req.onsuccess = () => {
      const items = (req.result as T[]) || [];
      items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      resolve(items);
    };
    req.onerror = () => reject(req.error || new Error(`Failed to list ${collection}.`));
    tx.oncomplete = () => db.close();
  });
}

export async function idbDelete(
  collection: CollectionName,
  id: string,
  ownerId: string
): Promise<void> {
  const existing = await idbGet(collection, id, ownerId);
  if (!existing) return;
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(collection, 'readwrite');
    const store = tx.objectStore(collection);
    const req = store.delete(id);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error || new Error(`Failed to delete from ${collection}.`));
    tx.oncomplete = () => db.close();
  });
}
