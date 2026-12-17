import {
  Timestamp,
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  query,
  serverTimestamp,
  setDoc,
  where,
} from 'firebase/firestore';
import { isValidFirestoreId, sanitizeId } from '../../lib/validators.ts';
import type {
  ActualPerformance,
  Channel,
  ChannelAudit,
  ImprovementHistory,
  Report,
  UserProfile,
  UserSettings,
  Video,
  VideoAnalysis,
  VideoComparison,
} from '../../types/domain.ts';
import { OperationType, auth, db, handleFirestoreError } from '../firebase.ts';
import {
  type BaseRecord,
  type CollectionName,
  idbDelete,
  idbGet,
  idbListByOwner,
  idbPut,
} from './indexedDbAdapter.ts';

export type StorageBackendMode = 'firestore' | 'indexeddb';

export interface CollectionTypeMap {
  users: UserProfile;
  channels: Channel;
  videos: Video;
  video_analyses: VideoAnalysis;
  channel_audits: ChannelAudit;
  video_comparisons: VideoComparison;
  improvement_history: ImprovementHistory;
  actual_performance: ActualPerformance;
  reports: Report;
  settings: UserSettings;
}

export function getActiveStorageMode(): StorageBackendMode {
  const user = auth?.currentUser;
  if (db && user && user.emailVerified) {
    return 'firestore';
  }
  return 'indexeddb';
}

export function getActiveOwnerId(): string {
  const user = auth?.currentUser;
  if (user && user.uid) return user.uid;
  return 'local_creator';
}

function normalizeFirestoreTimestamps<T extends BaseRecord>(raw: Record<string, unknown>): T {
  const copy: Record<string, unknown> = { ...raw };
  for (const key of ['createdAt', 'updatedAt']) {
    const val = copy[key];
    if (val instanceof Timestamp) {
      copy[key] = val.toDate().toISOString();
    } else if (val && typeof val === 'object' && 'toDate' in val && typeof (val as { toDate: () => Date }).toDate === 'function') {
      copy[key] = (val as { toDate: () => Date }).toDate().toISOString();
    }
  }
  return copy as T;
}

function stripUndefinedDeep<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => stripUndefinedDeep(item)) as unknown as T;
  }
  if (value !== null && typeof value === 'object') {
    const proto = Object.getPrototypeOf(value);
    if (proto === Object.prototype || proto === null) {
      const cleaned: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (v !== undefined) {
          cleaned[k] = stripUndefinedDeep(v);
        }
      }
      return cleaned as T;
    }
  }
  return value;
}

export async function saveRecord<K extends CollectionName>(
  col: K,
  record: CollectionTypeMap[K]
): Promise<CollectionTypeMap[K]> {
  if (!isValidFirestoreId(record.id)) {
    throw new Error(`Invalid record ID "${record.id}" for collection ${col}.`);
  }

  const mode = getActiveStorageMode();
  const ownerId = getActiveOwnerId();
  const now = new Date().toISOString();

  const normalized = stripUndefinedDeep<CollectionTypeMap[K]>({
    ...record,
    ownerId,
    createdAt: record.createdAt || now,
    updatedAt: now,
  });

  if (mode === 'firestore' && db) {
    const path = `${col}/${normalized.id}`;
    const ref = doc(db, col, normalized.id);
    let existingSnap;
    try {
      existingSnap = await getDoc(ref);
    } catch (err) {
      handleFirestoreError(err, OperationType.GET, path);
    }

    if (existingSnap.exists()) {
      const existingData = existingSnap.data();
      const updatePayload: Record<string, unknown> = {
        ...normalized,
        createdAt: existingData['createdAt'],
        updatedAt: serverTimestamp(),
      };
      try {
        await setDoc(ref, updatePayload);
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, path);
      }
    } else {
      try {
        await setDoc(ref, {
          ...normalized,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.CREATE, path);
      }
    }
    return normalized;
  }

  return idbPut(col, normalized);
}

export async function getRecord<K extends CollectionName>(
  col: K,
  id: string
): Promise<CollectionTypeMap[K] | null> {
  if (!isValidFirestoreId(id)) return null;
  const mode = getActiveStorageMode();
  const ownerId = getActiveOwnerId();

  if (mode === 'firestore' && db) {
    const path = `${col}/${id}`;
    try {
      const snap = await getDoc(doc(db, col, id));
      if (!snap.exists()) return null;
      return normalizeFirestoreTimestamps<CollectionTypeMap[K]>(snap.data());
    } catch (err) {
      handleFirestoreError(err, OperationType.GET, path);
    }
  }

  return idbGet<CollectionTypeMap[K]>(col, id, ownerId);
}

export async function listRecords<K extends CollectionName>(
  col: K,
  maxItems = 50
): Promise<CollectionTypeMap[K][]> {
  const mode = getActiveStorageMode();
  const ownerId = getActiveOwnerId();

  if (mode === 'firestore' && db) {
    if (col === 'users') {
      const self = await getRecord('users', ownerId);
      return self ? ([self] as CollectionTypeMap[K][]) : [];
    }
    try {
      const q = query(
        collection(db, col),
        where('ownerId', '==', ownerId),
        limit(Math.min(100, maxItems))
      );
      const snap = await getDocs(q);
      const rows = snap.docs.map((d) =>
        normalizeFirestoreTimestamps<CollectionTypeMap[K]>(d.data())
      );
      rows.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
      return rows;
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, col);
    }
  }

  const rows = await idbListByOwner<CollectionTypeMap[K]>(col, ownerId);
  return rows.slice(0, maxItems);
}

export async function deleteRecord<K extends CollectionName>(col: K, id: string): Promise<void> {
  if (!isValidFirestoreId(id)) return;
  const mode = getActiveStorageMode();
  const ownerId = getActiveOwnerId();

  if (mode === 'firestore' && db) {
    const path = `${col}/${id}`;
    try {
      await deleteDoc(doc(db, col, id));
      return;
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, path);
    }
  }

  await idbDelete(col, id, ownerId);
}

export async function runPersistenceRoundTripTest(): Promise<{
  status: 'PASS' | 'FAIL';
  backend: StorageBackendMode;
  details: string;
}> {
  const backend = getActiveStorageMode();
  const ownerId = getActiveOwnerId();
  const testId = sanitizeId('dbtest');
  const now = new Date().toISOString();

  try {
    const payload: Video = {
      id: testId,
      ownerId,
      source: 'upload',
      title: 'NOVA Persistence Verification Record',
      durationSeconds: 30,
      format: 'shorts',
      language: 'en',
      uploadStatus: 'UPLOADED',
      createdAt: now,
      updatedAt: now,
    };

    await saveRecord('videos', payload);
    const fetched = await getRecord('videos', testId);
    if (!fetched || fetched.id !== testId || fetched.title !== payload.title) {
      return {
        status: 'FAIL',
        backend,
        details: 'Record write succeeded but read-back verification failed.',
      };
    }

    await deleteRecord('videos', testId);
    const afterDelete = await getRecord('videos', testId);
    if (afterDelete !== null) {
      return {
        status: 'FAIL',
        backend,
        details: 'Cleanup delete failed; test record still exists.',
      };
    }

    return {
      status: 'PASS',
      backend,
      details: `Verified create, read, and delete round-trip on ${backend === 'firestore' ? 'Firebase Firestore' : 'IndexedDB fallback'}.`,
    };
  } catch (err) {
    return {
      status: 'FAIL',
      backend,
      details: err instanceof Error ? err.message : 'Unknown database error.',
    };
  }
}
