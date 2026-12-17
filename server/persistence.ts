import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import type {
  AnalysisStatus,
  Report,
  StructuredVideoAnalysisPayload,
  VideoFormat,
} from '../src/types/domain.ts';
import { getFirebaseAdminApp } from './auth.ts';
import { getServerConfig } from './config.ts';

export type PersistentJobStatus = AnalysisStatus | 'QUEUED' | 'CANCELLED';

export interface StagedUploadRecord {
  uploadId: string;
  ownerUid: string;
  originalFileName: string;
  sanitizedFileName: string;
  filePath: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  durationSeconds: number;
  format: VideoFormat;
  status: PersistentJobStatus;
  createdAt: string;
  expiresAt: number;
}

export interface AnalysisJobRecord {
  jobId: string;
  ownerUid: string;
  uploadId?: string;
  videoId: string;
  youtubeVideoId?: string;
  status: PersistentJobStatus;
  processingMode: 'FULL_VIDEO_GEMINI' | 'SAMPLED_FRAMES_FALLBACK' | 'METADATA_ONLY';
  modelUsed: string;
  sourceSha256?: string;
  attempts: number;
  maxAttempts: number;
  error?: string;
  blockedReason?: string;
  result?: StructuredVideoAnalysisPayload;
  createdAt: string;
  updatedAt: string;
  expiresAt: number;
}

export interface PendingOAuthStateRecord {
  state: string;
  ownerUid: string;
  nonceHash: string;
  bindingHash: string;
  codeVerifier: string;
  expiresAt: number;
}

export interface YouTubeSessionEntry {
  ownerUid: string;
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
  scope: string;
  connectedAt: string;
}

export interface PersistenceHealthInfo {
  backend: 'firestore-admin' | 'file-encrypted' | 'memory-test';
  configured: boolean;
  distributedReady: boolean;
  status: 'READY' | 'BLOCKED';
  reason?: string;
}

export class PersistenceBlockedError extends Error {
  readonly statusCode = 503;
  readonly code = 'PERSISTENCE_BLOCKED';
  constructor(message: string) {
    super(message);
    this.name = 'PersistenceBlockedError';
  }
}

export class JobConflictError extends Error {
  readonly statusCode = 409;
  constructor(message: string) {
    super(message);
    this.name = 'JobConflictError';
  }
}

export class QuotaExceededError extends Error {
  readonly statusCode = 429;
  constructor(message: string) {
    super(message);
    this.name = 'QuotaExceededError';
  }
}

export function getEncryptionKey(): Buffer {
  const cfg = getServerConfig();
  const raw =
    cfg.sessionEncryptionKey ||
    process.env['SESSION_ENCRYPTION_KEY'] ||
    process.env['ENCRYPTION_KEY'] ||
    `${cfg.appUrl}|${cfg.firebaseProjectId || 'local'}|${process.env['APPLET_ID'] || 'nova-yt'}`;
  return crypto.createHash('sha256').update(raw, 'utf8').digest();
}

export function encryptSecret(plaintext: string): string {
  const key = getEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('base64')}:${tag.toString('base64')}:${ciphertext.toString('base64')}`;
}

export function decryptSecret(encoded: string): string {
  if (!encoded.startsWith('v1:')) {
    return encoded;
  }
  const parts = encoded.split(':');
  if (parts.length !== 4) {
    throw new Error('Corrupted encrypted secret payload.');
  }
  const key = getEncryptionKey();
  const iv = Buffer.from(parts[1], 'base64');
  const tag = Buffer.from(parts[2], 'base64');
  const ciphertext = Buffer.from(parts[3], 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

export interface PersistenceStore {
  getHealthInfo(): PersistenceHealthInfo;

  // Staged Uploads
  saveStagedUpload(record: StagedUploadRecord): Promise<void>;
  getStagedUpload(uploadId: string): Promise<StagedUploadRecord | null>;
  updateStagedUploadStatus(uploadId: string, ownerUid: string, status: PersistentJobStatus): Promise<void>;
  deleteStagedUpload(uploadId: string): Promise<void>;
  cleanupExpiredStagedUploads(nowMs?: number): Promise<StagedUploadRecord[]>;

  // Analysis Jobs
  createQueuedJob(
    job: AnalysisJobRecord,
    limits: { maxConcurrentPerUser: number; dedupeKey?: string }
  ): Promise<void>;
  transitionJobState(
    jobId: string,
    ownerUid: string,
    allowedFrom: PersistentJobStatus[],
    patch: Partial<AnalysisJobRecord>
  ): Promise<AnalysisJobRecord | null>;
  getAnalysisJob(jobId: string): Promise<AnalysisJobRecord | null>;
  listAnalysisJobsByOwner(ownerUid: string, limit?: number): Promise<AnalysisJobRecord[]>;
  countStagedUploadsByOwner(ownerUid: string): Promise<number>;

  // OAuth States (single-use atomic)
  saveOAuthState(record: PendingOAuthStateRecord): Promise<void>;
  hasPendingOAuthState(state: string, nowMs?: number): Promise<boolean>;
  consumeOAuthState(state: string, nowMs?: number): Promise<PendingOAuthStateRecord | null>;

  // YouTube Sessions (encrypted tokens at rest)
  saveYouTubeSession(sessionId: string, entry: YouTubeSessionEntry): Promise<void>;
  getYouTubeSession(sessionId: string): Promise<YouTubeSessionEntry | null>;
  deleteYouTubeSession(sessionId: string): Promise<void>;

  // Reports & Quotas
  saveReport(report: Report): Promise<void>;
  listReportsByOwner(ownerUid: string, limit?: number): Promise<Report[]>;
  consumeDailyQuota(ownerUid: string, quotaType: 'analysis' | 'seo', maxPerDay: number): Promise<void>;
}

const JOB_TTL_MS = 30 * 24 * 60 * 60 * 1000;

interface SerializedEncryptedDiskState {
  stagedUploads: Record<string, StagedUploadRecord>;
  analysisJobs: Record<string, AnalysisJobRecord>;
  oauthStates: Record<string, Omit<PendingOAuthStateRecord, 'codeVerifier'> & { codeVerifierEnc: string }>;
  youtubeSessions: Record<
    string,
    Omit<YouTubeSessionEntry, 'accessToken' | 'refreshToken'> & {
      accessTokenEnc: string;
      refreshTokenEnc?: string;
    }
  >;
  reports: Report[];
  quotas: Record<string, { analysis: number; seo: number; updatedAt: string }>;
}

/**
 * AES-256-GCM encrypted disk-backed persistence store for single-instance survival across restarts
 * and deterministic tests. Not shared across multiple remote instances.
 */
export class EncryptedFilePersistenceStore implements PersistenceStore {
  private readonly filePath: string;
  private readonly healthReason?: string;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(filePath: string, healthReason?: string) {
    this.filePath = filePath;
    this.healthReason = healthReason;
  }

  getHealthInfo(): PersistenceHealthInfo {
    return {
      backend: 'file-encrypted',
      configured: true,
      distributedReady: false,
      status: 'BLOCKED',
      reason:
        this.healthReason ||
        'Using single-instance encrypted local disk persistence; multi-instance shared Firestore Admin persistence is unavailable.',
    };
  }

  private emptyState(): SerializedEncryptedDiskState {
    return {
      stagedUploads: {},
      analysisJobs: {},
      oauthStates: {},
      youtubeSessions: {},
      reports: [],
      quotas: {},
    };
  }

  private async readState(): Promise<SerializedEncryptedDiskState> {
    try {
      const raw = await fsp.readFile(this.filePath, 'utf8');
      if (!raw.trim()) return this.emptyState();
      const parsedJson = decryptSecret(raw.trim());
      const parsed = JSON.parse(parsedJson) as Partial<SerializedEncryptedDiskState>;
      return {
        stagedUploads: parsed.stagedUploads || {},
        analysisJobs: parsed.analysisJobs || {},
        oauthStates: parsed.oauthStates || {},
        youtubeSessions: parsed.youtubeSessions || {},
        reports: Array.isArray(parsed.reports) ? parsed.reports : [],
        quotas: parsed.quotas || {},
      };
    } catch {
      return this.emptyState();
    }
  }

  private async writeState(state: SerializedEncryptedDiskState): Promise<void> {
    await fsp.mkdir(path.dirname(this.filePath), { recursive: true });
    const encrypted = encryptSecret(JSON.stringify(state));
    const tmp = `${this.filePath}.${crypto.randomUUID()}.tmp`;
    await fsp.writeFile(tmp, encrypted, { encoding: 'utf8', mode: 0o600 });
    await fsp.rename(tmp, this.filePath);
  }

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.then(fn, fn);
    this.writeQueue = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  async saveStagedUpload(record: StagedUploadRecord): Promise<void> {
    await this.runSerialized(async () => {
      const state = await this.readState();
      state.stagedUploads[record.uploadId] = record;
      await this.writeState(state);
    });
  }

  async getStagedUpload(uploadId: string): Promise<StagedUploadRecord | null> {
    const state = await this.readState();
    const rec = state.stagedUploads[uploadId];
    if (!rec) return null;
    if (rec.expiresAt <= Date.now()) {
      return null;
    }
    return rec;
  }

  async updateStagedUploadStatus(
    uploadId: string,
    ownerUid: string,
    status: PersistentJobStatus
  ): Promise<void> {
    await this.runSerialized(async () => {
      const state = await this.readState();
      const rec = state.stagedUploads[uploadId];
      if (rec && rec.ownerUid === ownerUid) {
        rec.status = status;
        await this.writeState(state);
      }
    });
  }

  async deleteStagedUpload(uploadId: string): Promise<void> {
    await this.runSerialized(async () => {
      const state = await this.readState();
      if (state.stagedUploads[uploadId]) {
        delete state.stagedUploads[uploadId];
        await this.writeState(state);
      }
    });
  }

  async cleanupExpiredStagedUploads(nowMs = Date.now()): Promise<StagedUploadRecord[]> {
    return this.runSerialized(async () => {
      const state = await this.readState();
      const expired: StagedUploadRecord[] = [];
      for (const [id, rec] of Object.entries(state.stagedUploads)) {
        if (rec.expiresAt <= nowMs) {
          expired.push(rec);
          delete state.stagedUploads[id];
        }
      }
      if (expired.length > 0) {
        await this.writeState(state);
      }
      return expired;
    });
  }

  async createQueuedJob(
    job: AnalysisJobRecord,
    limits: { maxConcurrentPerUser: number; dedupeKey?: string }
  ): Promise<void> {
    await this.runSerialized(async () => {
      const state = await this.readState();
      const activeJobs = Object.values(state.analysisJobs).filter(
        (j) =>
          j.ownerUid === job.ownerUid &&
          (j.status === 'QUEUED' || j.status === 'PROCESSING') &&
          j.expiresAt > Date.now()
      );
      if (activeJobs.length >= limits.maxConcurrentPerUser) {
        throw new QuotaExceededError(
          `Maximum concurrent analyses (${limits.maxConcurrentPerUser}) reached. Wait for active jobs to finish.`
        );
      }
      if (limits.dedupeKey) {
        const dup = activeJobs.find(
          (j) =>
            (j.uploadId && `upload:${j.uploadId}` === limits.dedupeKey) ||
            (j.youtubeVideoId && `yt:${j.youtubeVideoId}` === limits.dedupeKey)
        );
        if (dup) {
          throw new JobConflictError(
            `An analysis job (${dup.jobId}) for this video is already in progress.`
          );
        }
      }
      state.analysisJobs[job.jobId] = {
        ...job,
        expiresAt: job.expiresAt || Date.now() + JOB_TTL_MS,
      };
      await this.writeState(state);
    });
  }

  async transitionJobState(
    jobId: string,
    ownerUid: string,
    allowedFrom: PersistentJobStatus[],
    patch: Partial<AnalysisJobRecord>
  ): Promise<AnalysisJobRecord | null> {
    return this.runSerialized(async () => {
      const state = await this.readState();
      const existing = state.analysisJobs[jobId];
      if (!existing || existing.ownerUid !== ownerUid) return null;
      if (!allowedFrom.includes(existing.status)) return null;
      const updated: AnalysisJobRecord = {
        ...existing,
        ...patch,
        jobId: existing.jobId,
        ownerUid: existing.ownerUid,
        updatedAt: new Date().toISOString(),
      };
      state.analysisJobs[jobId] = updated;
      await this.writeState(state);
      return updated;
    });
  }

  async getAnalysisJob(jobId: string): Promise<AnalysisJobRecord | null> {
    const state = await this.readState();
    return state.analysisJobs[jobId] || null;
  }

  async listAnalysisJobsByOwner(ownerUid: string, limit = 50): Promise<AnalysisJobRecord[]> {
    const state = await this.readState();
    return Object.values(state.analysisJobs)
      .filter((j) => j.ownerUid === ownerUid)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, limit);
  }

  async countStagedUploadsByOwner(ownerUid: string): Promise<number> {
    const state = await this.readState();
    const now = Date.now();
    return Object.values(state.stagedUploads).filter(
      (u) => u.ownerUid === ownerUid && u.expiresAt > now
    ).length;
  }

  async saveOAuthState(record: PendingOAuthStateRecord): Promise<void> {
    await this.runSerialized(async () => {
      const state = await this.readState();
      const now = Date.now();
      for (const [k, v] of Object.entries(state.oauthStates)) {
        if (v.expiresAt <= now) delete state.oauthStates[k];
      }
      state.oauthStates[record.state] = {
        state: record.state,
        ownerUid: record.ownerUid,
        nonceHash: record.nonceHash,
        bindingHash: record.bindingHash,
        codeVerifierEnc: encryptSecret(record.codeVerifier),
        expiresAt: record.expiresAt,
      };
      await this.writeState(state);
    });
  }

  async hasPendingOAuthState(stateId: string, nowMs = Date.now()): Promise<boolean> {
    const state = await this.readState();
    const entry = state.oauthStates[stateId];
    return Boolean(entry && entry.expiresAt > nowMs);
  }

  async consumeOAuthState(stateId: string, nowMs = Date.now()): Promise<PendingOAuthStateRecord | null> {
    return this.runSerialized(async () => {
      const state = await this.readState();
      const entry = state.oauthStates[stateId];
      if (!entry) return null;
      delete state.oauthStates[stateId];
      await this.writeState(state);
      if (entry.expiresAt <= nowMs) return null;
      return {
        state: entry.state,
        ownerUid: entry.ownerUid,
        nonceHash: entry.nonceHash,
        bindingHash: entry.bindingHash,
        codeVerifier: decryptSecret(entry.codeVerifierEnc),
        expiresAt: entry.expiresAt,
      };
    });
  }

  async saveYouTubeSession(sessionId: string, entry: YouTubeSessionEntry): Promise<void> {
    await this.runSerialized(async () => {
      const state = await this.readState();
      state.youtubeSessions[sessionId] = {
        ownerUid: entry.ownerUid,
        accessTokenEnc: encryptSecret(entry.accessToken),
        ...(entry.refreshToken ? { refreshTokenEnc: encryptSecret(entry.refreshToken) } : {}),
        expiresAt: entry.expiresAt,
        scope: entry.scope,
        connectedAt: entry.connectedAt,
      };
      await this.writeState(state);
    });
  }

  async getYouTubeSession(sessionId: string): Promise<YouTubeSessionEntry | null> {
    const state = await this.readState();
    const raw = state.youtubeSessions[sessionId];
    if (!raw) return null;
    if (raw.expiresAt <= Date.now() && !raw.refreshTokenEnc) {
      await this.deleteYouTubeSession(sessionId);
      return null;
    }
    try {
      return {
        ownerUid: raw.ownerUid,
        accessToken: decryptSecret(raw.accessTokenEnc),
        ...(raw.refreshTokenEnc ? { refreshToken: decryptSecret(raw.refreshTokenEnc) } : {}),
        expiresAt: raw.expiresAt,
        scope: raw.scope,
        connectedAt: raw.connectedAt,
      };
    } catch {
      return null;
    }
  }

  async deleteYouTubeSession(sessionId: string): Promise<void> {
    await this.runSerialized(async () => {
      const state = await this.readState();
      if (state.youtubeSessions[sessionId]) {
        delete state.youtubeSessions[sessionId];
        await this.writeState(state);
      }
    });
  }

  async saveReport(report: Report): Promise<void> {
    await this.runSerialized(async () => {
      const state = await this.readState();
      state.reports = [report, ...state.reports.filter((r) => r.id !== report.id)].slice(0, 500);
      await this.writeState(state);
    });
  }

  async listReportsByOwner(ownerUid: string, limit = 50): Promise<Report[]> {
    const state = await this.readState();
    return state.reports.filter((r) => r.ownerId === ownerUid).slice(0, limit);
  }

  async consumeDailyQuota(
    ownerUid: string,
    quotaType: 'analysis' | 'seo',
    maxPerDay: number
  ): Promise<void> {
    await this.runSerialized(async () => {
      const state = await this.readState();
      const dateKey = `${ownerUid}:${new Date().toISOString().slice(0, 10)}`;
      const current = state.quotas[dateKey] || {
        analysis: 0,
        seo: 0,
        updatedAt: new Date().toISOString(),
      };
      if (current[quotaType] >= maxPerDay) {
        throw new QuotaExceededError(
          `Daily ${quotaType} quota (${maxPerDay}/day) reached for your account.`
        );
      }
      current[quotaType] += 1;
      current.updatedAt = new Date().toISOString();
      state.quotas[dateKey] = current;
      await this.writeState(state);
    });
  }
}

/**
 * Multi-instance persistent store backed by Firebase Admin Firestore with atomic transactions
 * and AES-256-GCM encryption for OAuth secrets at rest.
 */
export class FirestoreAdminPersistenceStore implements PersistenceStore {
  private readonly db: Firestore;

  constructor(db: Firestore) {
    this.db = db;
  }

  getHealthInfo(): PersistenceHealthInfo {
    return {
      backend: 'firestore-admin',
      configured: true,
      distributedReady: true,
      status: 'READY',
    };
  }

  async saveStagedUpload(record: StagedUploadRecord): Promise<void> {
    await this.db.collection('server_staged_uploads').doc(record.uploadId).set(record);
  }

  async getStagedUpload(uploadId: string): Promise<StagedUploadRecord | null> {
    const snap = await this.db.collection('server_staged_uploads').doc(uploadId).get();
    if (!snap.exists) return null;
    const rec = snap.data() as StagedUploadRecord;
    return rec.expiresAt <= Date.now() ? null : rec;
  }

  async updateStagedUploadStatus(
    uploadId: string,
    ownerUid: string,
    status: PersistentJobStatus
  ): Promise<void> {
    const ref = this.db.collection('server_staged_uploads').doc(uploadId);
    await this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) return;
      const rec = snap.data() as StagedUploadRecord;
      if (rec.ownerUid === ownerUid) {
        tx.update(ref, { status });
      }
    });
  }

  async deleteStagedUpload(uploadId: string): Promise<void> {
    await this.db.collection('server_staged_uploads').doc(uploadId).delete();
  }

  async cleanupExpiredStagedUploads(nowMs = Date.now()): Promise<StagedUploadRecord[]> {
    const snap = await this.db
      .collection('server_staged_uploads')
      .where('expiresAt', '<=', nowMs)
      .limit(50)
      .get();
    const expired: StagedUploadRecord[] = [];
    for (const docSnap of snap.docs) {
      expired.push(docSnap.data() as StagedUploadRecord);
      await docSnap.ref.delete();
    }
    return expired;
  }

  async createQueuedJob(
    job: AnalysisJobRecord,
    limits: { maxConcurrentPerUser: number; dedupeKey?: string }
  ): Promise<void> {
    const jobsCol = this.db.collection('server_analysis_jobs');
    await this.db.runTransaction(async (tx) => {
      const activeSnap = await tx.get(
        jobsCol.where('ownerUid', '==', job.ownerUid).where('status', 'in', ['QUEUED', 'PROCESSING'])
      );
      const active = activeSnap.docs.map((d) => d.data() as AnalysisJobRecord);
      if (active.length >= limits.maxConcurrentPerUser) {
        throw new QuotaExceededError(
          `Maximum concurrent analyses (${limits.maxConcurrentPerUser}) reached.`
        );
      }
      if (limits.dedupeKey) {
        const dup = active.find(
          (j) =>
            (j.uploadId && `upload:${j.uploadId}` === limits.dedupeKey) ||
            (j.youtubeVideoId && `yt:${j.youtubeVideoId}` === limits.dedupeKey)
        );
        if (dup) {
          throw new JobConflictError(
            `An analysis job (${dup.jobId}) for this video is already in progress.`
          );
        }
      }
      tx.set(jobsCol.doc(job.jobId), {
        ...job,
        expiresAt: job.expiresAt || Date.now() + JOB_TTL_MS,
      });
    });
  }

  async transitionJobState(
    jobId: string,
    ownerUid: string,
    allowedFrom: PersistentJobStatus[],
    patch: Partial<AnalysisJobRecord>
  ): Promise<AnalysisJobRecord | null> {
    const ref = this.db.collection('server_analysis_jobs').doc(jobId);
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) return null;
      const existing = snap.data() as AnalysisJobRecord;
      if (existing.ownerUid !== ownerUid || !allowedFrom.includes(existing.status)) return null;
      const updated: AnalysisJobRecord = {
        ...existing,
        ...patch,
        jobId: existing.jobId,
        ownerUid: existing.ownerUid,
        updatedAt: new Date().toISOString(),
      };
      tx.set(ref, updated);
      return updated;
    });
  }

  async getAnalysisJob(jobId: string): Promise<AnalysisJobRecord | null> {
    const snap = await this.db.collection('server_analysis_jobs').doc(jobId).get();
    return snap.exists ? (snap.data() as AnalysisJobRecord) : null;
  }

  async listAnalysisJobsByOwner(ownerUid: string, limit = 50): Promise<AnalysisJobRecord[]> {
    const snap = await this.db
      .collection('server_analysis_jobs')
      .where('ownerUid', '==', ownerUid)
      .limit(limit)
      .get();
    return snap.docs
      .map((d) => d.data() as AnalysisJobRecord)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async countStagedUploadsByOwner(ownerUid: string): Promise<number> {
    const snap = await this.db
      .collection('server_staged_uploads')
      .where('ownerUid', '==', ownerUid)
      .get();
    const now = Date.now();
    return snap.docs.filter((d) => (d.data() as StagedUploadRecord).expiresAt > now).length;
  }

  async saveOAuthState(record: PendingOAuthStateRecord): Promise<void> {
    await this.db.collection('server_oauth_states').doc(record.state).set({
      state: record.state,
      ownerUid: record.ownerUid,
      nonceHash: record.nonceHash,
      bindingHash: record.bindingHash,
      codeVerifierEnc: encryptSecret(record.codeVerifier),
      expiresAt: record.expiresAt,
    });
  }

  async hasPendingOAuthState(stateId: string, nowMs = Date.now()): Promise<boolean> {
    const snap = await this.db.collection('server_oauth_states').doc(stateId).get();
    if (!snap.exists) return false;
    const data = snap.data() as { expiresAt: number };
    return data.expiresAt > nowMs;
  }

  async consumeOAuthState(stateId: string, nowMs = Date.now()): Promise<PendingOAuthStateRecord | null> {
    const ref = this.db.collection('server_oauth_states').doc(stateId);
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) return null;
      const data = snap.data() as {
        state: string;
        ownerUid: string;
        nonceHash: string;
        bindingHash: string;
        codeVerifierEnc: string;
        expiresAt: number;
      };
      tx.delete(ref);
      if (data.expiresAt <= nowMs) return null;
      return {
        state: data.state,
        ownerUid: data.ownerUid,
        nonceHash: data.nonceHash,
        bindingHash: data.bindingHash,
        codeVerifier: decryptSecret(data.codeVerifierEnc),
        expiresAt: data.expiresAt,
      };
    });
  }

  async saveYouTubeSession(sessionId: string, entry: YouTubeSessionEntry): Promise<void> {
    await this.db.collection('server_youtube_sessions').doc(sessionId).set({
      ownerUid: entry.ownerUid,
      accessTokenEnc: encryptSecret(entry.accessToken),
      ...(entry.refreshToken ? { refreshTokenEnc: encryptSecret(entry.refreshToken) } : {}),
      expiresAt: entry.expiresAt,
      scope: entry.scope,
      connectedAt: entry.connectedAt,
    });
  }

  async getYouTubeSession(sessionId: string): Promise<YouTubeSessionEntry | null> {
    const snap = await this.db.collection('server_youtube_sessions').doc(sessionId).get();
    if (!snap.exists) return null;
    const data = snap.data() as {
      ownerUid: string;
      accessTokenEnc: string;
      refreshTokenEnc?: string;
      expiresAt: number;
      scope: string;
      connectedAt: string;
    };
    if (data.expiresAt <= Date.now() && !data.refreshTokenEnc) {
      await snap.ref.delete();
      return null;
    }
    return {
      ownerUid: data.ownerUid,
      accessToken: decryptSecret(data.accessTokenEnc),
      ...(data.refreshTokenEnc ? { refreshToken: decryptSecret(data.refreshTokenEnc) } : {}),
      expiresAt: data.expiresAt,
      scope: data.scope,
      connectedAt: data.connectedAt,
    };
  }

  async deleteYouTubeSession(sessionId: string): Promise<void> {
    await this.db.collection('server_youtube_sessions').doc(sessionId).delete();
  }

  async saveReport(report: Report): Promise<void> {
    await this.db.collection('server_reports').doc(report.id).set(report);
  }

  async listReportsByOwner(ownerUid: string, limit = 50): Promise<Report[]> {
    const snap = await this.db
      .collection('server_reports')
      .where('ownerId', '==', ownerUid)
      .limit(limit)
      .get();
    return snap.docs
      .map((d) => d.data() as Report)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async consumeDailyQuota(
    ownerUid: string,
    quotaType: 'analysis' | 'seo',
    maxPerDay: number
  ): Promise<void> {
    const dateKey = `${ownerUid}_${new Date().toISOString().slice(0, 10)}`;
    const ref = this.db.collection('server_daily_quotas').doc(dateKey);
    await this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const current = snap.exists
        ? (snap.data() as { analysis: number; seo: number })
        : { analysis: 0, seo: 0 };
      if ((current[quotaType] || 0) >= maxPerDay) {
        throw new QuotaExceededError(
          `Daily ${quotaType} quota (${maxPerDay}/day) reached for your account.`
        );
      }
      tx.set(ref, {
        ...current,
        [quotaType]: (current[quotaType] || 0) + 1,
        updatedAt: new Date().toISOString(),
      });
    });
  }
}

/**
 * Strict fail-closed wrapper when production multi-instance persistence is required
 * and Firestore Admin IAM is unavailable.
 */
export class BlockedPersistenceStore implements PersistenceStore {
  private readonly reason: string;
  constructor(reason: string) {
    this.reason = reason;
  }
  getHealthInfo(): PersistenceHealthInfo {
    return {
      backend: 'firestore-admin',
      configured: false,
      distributedReady: false,
      status: 'BLOCKED',
      reason: this.reason,
    };
  }
  private fail(): never {
    throw new PersistenceBlockedError(this.reason);
  }
  async saveStagedUpload(): Promise<void> {
    this.fail();
  }
  async getStagedUpload(): Promise<StagedUploadRecord | null> {
    this.fail();
  }
  async updateStagedUploadStatus(): Promise<void> {
    this.fail();
  }
  async deleteStagedUpload(): Promise<void> {
    this.fail();
  }
  async cleanupExpiredStagedUploads(): Promise<StagedUploadRecord[]> {
    return [];
  }
  async createQueuedJob(): Promise<void> {
    this.fail();
  }
  async transitionJobState(): Promise<AnalysisJobRecord | null> {
    this.fail();
  }
  async getAnalysisJob(): Promise<AnalysisJobRecord | null> {
    this.fail();
  }
  async listAnalysisJobsByOwner(): Promise<AnalysisJobRecord[]> {
    this.fail();
  }
  async countStagedUploadsByOwner(): Promise<number> {
    return 0;
  }
  async saveOAuthState(): Promise<void> {
    this.fail();
  }
  async hasPendingOAuthState(): Promise<boolean> {
    return false;
  }
  async consumeOAuthState(): Promise<PendingOAuthStateRecord | null> {
    this.fail();
  }
  async saveYouTubeSession(): Promise<void> {
    this.fail();
  }
  async getYouTubeSession(): Promise<YouTubeSessionEntry | null> {
    return null;
  }
  async deleteYouTubeSession(): Promise<void> {
    this.fail();
  }
  async saveReport(): Promise<void> {
    this.fail();
  }
  async listReportsByOwner(): Promise<Report[]> {
    this.fail();
  }
  async consumeDailyQuota(): Promise<void> {
    this.fail();
  }
}

function getFirestoreDatabaseId(): string | undefined {
  try {
    const cfgPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
    if (fs.existsSync(cfgPath)) {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as {
        firestoreDatabaseId?: string;
      };
      return parsed.firestoreDatabaseId || undefined;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export const DEFAULT_LOCAL_PERSISTENCE_PATH = path.join(
  os.tmpdir(),
  'nova-youtube-uploads',
  'nova-state.enc.json'
);

let cachedStore: PersistenceStore | null = null;
let cachedProbePromise: Promise<PersistenceStore> | null = null;

export async function resolveRuntimePersistenceStore(): Promise<PersistenceStore> {
  if (cachedStore) return cachedStore;
  if (cachedProbePromise) return cachedProbePromise;

  cachedProbePromise = (async () => {
    const cfg = getServerConfig();
    const adminApp = getFirebaseAdminApp();
    const dbId = getFirestoreDatabaseId();

    if (adminApp && cfg.firebaseProjectId) {
      try {
        const db = dbId ? getFirestore(adminApp, dbId) : getFirestore(adminApp);
        await db.collection('_health_probe').doc('check').get();
        cachedStore = new FirestoreAdminPersistenceStore(db);
        return cachedStore;
      } catch (err) {
        const reason = `Firebase Admin Firestore IAM unavailable (${err instanceof Error ? err.message : 'PERMISSION_DENIED'}).`;
        const requireDistributed =
          process.env['REQUIRE_DISTRIBUTED_PERSISTENCE'] === '1' ||
          (process.env['NODE_ENV'] === 'production' &&
            process.env['ALLOW_LOCAL_DISK_PERSISTENCE'] !== '1');
        cachedStore = requireDistributed
          ? new BlockedPersistenceStore(reason)
          : new EncryptedFilePersistenceStore(DEFAULT_LOCAL_PERSISTENCE_PATH, reason);
        return cachedStore;
      }
    }

    const reason = 'Firebase Admin projectId or Firestore database configuration missing.';
    const requireDistributed = process.env['REQUIRE_DISTRIBUTED_PERSISTENCE'] === '1';
    cachedStore = requireDistributed
      ? new BlockedPersistenceStore(reason)
      : new EncryptedFilePersistenceStore(DEFAULT_LOCAL_PERSISTENCE_PATH, reason);
    return cachedStore;
  })();

  return cachedProbePromise;
}

export function resetCachedPersistenceStoreForTests(): void {
  cachedStore = null;
  cachedProbePromise = null;
}
