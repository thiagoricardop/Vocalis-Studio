import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import type { ComparisonSlot, ReaderSettings, StudioDocument } from '../types';

export interface StoredAudioEntry {
  cacheKey: string;
  pcm: Float32Array;
  sampleRate: number;
  durationSec: number;
  generationMs: number;
  createdAt: number;
  mp3Bytes?: Uint8Array;
}

export interface StoredComparisonSession {
  id: string;
  text: string;
  speed: number;
  slots: ComparisonSlot[];
  winnerSlotId?: 'A' | 'B' | 'C';
  updatedAt: number;
}

interface VocalisDB extends DBSchema {
  documents: {
    key: string;
    value: StudioDocument;
    indexes: { 'by-updated': number };
  };
  audioCache: {
    key: string;
    value: StoredAudioEntry;
    indexes: { 'by-created': number };
  };
  comparisons: {
    key: string;
    value: StoredComparisonSession;
  };
  kv: {
    key: string;
    value: { key: string; value: unknown };
  };
}

const DB_NAME = 'vocalis-studio-db';
const DB_VERSION = 1;

let dbPromise: Promise<IDBPDatabase<VocalisDB>> | null = null;

async function getDb(): Promise<IDBPDatabase<VocalisDB> | null> {
  if (typeof indexedDB === 'undefined') return null;
  if (!dbPromise) {
    dbPromise = openDB<VocalisDB>(DB_NAME, DB_VERSION, {
      upgrade(db) {
        if (!db.objectStoreNames.contains('documents')) {
          const docStore = db.createObjectStore('documents', { keyPath: 'id' });
          docStore.createIndex('by-updated', 'updatedAt');
        }
        if (!db.objectStoreNames.contains('audioCache')) {
          const audStore = db.createObjectStore('audioCache', { keyPath: 'cacheKey' });
          audStore.createIndex('by-created', 'createdAt');
        }
        if (!db.objectStoreNames.contains('comparisons')) {
          db.createObjectStore('comparisons', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('kv')) {
          db.createObjectStore('kv', { keyPath: 'key' });
        }
      },
    });
  }
  return dbPromise;
}

export async function saveDocumentToDb(doc: StudioDocument): Promise<void> {
  const db = await getDb();
  if (!db) return;
  await db.put('documents', doc);
}

export async function loadAllDocumentsFromDb(): Promise<StudioDocument[]> {
  const db = await getDb();
  if (!db) return [];
  const docs = await db.getAllFromIndex('documents', 'by-updated');
  return docs.reverse();
}

export async function deleteDocumentFromDb(id: string): Promise<void> {
  const db = await getDb();
  if (!db) return;
  await db.delete('documents', id);
}

export async function saveAudioChunkToDb(entry: StoredAudioEntry): Promise<void> {
  const db = await getDb();
  if (!db) return;
  try {
    await db.put('audioCache', entry);
  } catch {
    // Handle quota exceeded gracefully by evicting oldest 25 entries
    const tx = db.transaction('audioCache', 'readwrite');
    const keys = await tx.store.index('by-created').getAllKeys(undefined, 25);
    for (const k of keys) {
      await tx.store.delete(k);
    }
    await tx.done;
    await db.put('audioCache', entry).catch(() => {});
  }
}

export async function loadAudioChunkFromDb(cacheKey: string): Promise<StoredAudioEntry | undefined> {
  const db = await getDb();
  if (!db) return undefined;
  return db.get('audioCache', cacheKey);
}

export async function clearAudioCacheDb(): Promise<void> {
  const db = await getDb();
  if (!db) return;
  await db.clear('audioCache');
}

export async function getAudioCacheStats(): Promise<{ count: number; totalBytes: number }> {
  const db = await getDb();
  if (!db) return { count: 0, totalBytes: 0 };
  const all = await db.getAll('audioCache');
  const totalBytes = all.reduce((sum, e) => sum + (e.pcm?.byteLength ?? 0), 0);
  return { count: all.length, totalBytes };
}

export async function saveComparisonSession(session: StoredComparisonSession): Promise<void> {
  const db = await getDb();
  if (!db) return;
  await db.put('comparisons', session);
}

export async function loadLatestComparisonSession(): Promise<StoredComparisonSession | undefined> {
  const db = await getDb();
  if (!db) return undefined;
  return db.get('comparisons', 'active');
}

export async function saveSettingsToDb(settings: ReaderSettings): Promise<void> {
  const db = await getDb();
  if (!db) return;
  await db.put('kv', { key: 'readerSettings', value: settings });
}

export async function loadSettingsFromDb(): Promise<ReaderSettings | undefined> {
  const db = await getDb();
  if (!db) return undefined;
  const row = await db.get('kv', 'readerSettings');
  return row?.value as ReaderSettings | undefined;
}

export async function saveFavoritesToDb(voiceIds: string[]): Promise<void> {
  const db = await getDb();
  if (!db) return;
  await db.put('kv', { key: 'favoriteVoices', value: voiceIds });
}

export async function loadFavoritesFromDb(): Promise<string[] | undefined> {
  const db = await getDb();
  if (!db) return undefined;
  const row = await db.get('kv', 'favoriteVoices');
  return row?.value as string[] | undefined;
}

export async function estimateBrowserStorageUsage(): Promise<{ usageBytes: number; quotaBytes: number } | null> {
  if (typeof navigator === 'undefined' || !navigator.storage?.estimate) return null;
  try {
    const est = await navigator.storage.estimate();
    return {
      usageBytes: est.usage ?? 0,
      quotaBytes: est.quota ?? 0,
    };
  } catch {
    return null;
  }
}
