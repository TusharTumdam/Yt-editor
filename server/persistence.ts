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
  backend: 'firestore-admin' | 'file-encrypted' | 'blocked';
  configured: boolean;
  distributedReady: boolean;
  status: 'READY' | 'BLOCKED';
  encryptionKeyStatus: 'READY' | 'BLOCKED';
  reason?: string;
}

export interface RateLimitCheckResult {
  allowed: boolean;
  retryAfterSeconds: number;
  distributed: boolean;
  remaining: number;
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

const WEAK_KEY_PATTERNS = [
  /^my_/i,
  /changeme/i,
  /placeholder/i,
  /your[_-]?secret/i,
  /default/i,
  /example/i,
  /^test/i,
  /123456/,
];

let devEphemeralRandomKey: Buffer | null = null;

export function validateSessionEncryptionKey(rawKey: string | undefined): {
  valid: boolean;
  key?: Buffer;
  reason?: string;
} {
  const trimmed = (rawKey || '').trim();
  if (!trimmed) {
    return { valid: false, reason: 'SESSION_ENCRYPTION_KEY is missing.' };
  }
  for (const pattern of WEAK_KEY_PATTERNS) {
    if (pattern.test(trimmed)) {
      return { valid: false, reason: 'SESSION_ENCRYPTION_KEY resembles a placeholder or weak value.' };
    }
  }
  if (/^[0-9a-f]{64,}$/i.test(trimmed)) {
    const buf = Buffer.from(trimmed.slice(0, 64), 'hex');
    if (new Set(buf).size < 10) {
      return { valid: false, reason: 'SESSION_ENCRYPTION_KEY hex entropy is insufficient.' };
    }
    return { valid: true, key: buf };
  }
  if (trimmed.length < 32) {
    return {
      valid: false,
      reason: 'SESSION_ENCRYPTION_KEY must be at least 32 characters (or 64 hex chars).',
    };
  }
  if (new Set(trimmed).size < 12) {
    return {
      valid: false,
      reason: 'SESSION_ENCRYPTION_KEY lacks character entropy (at least 12 distinct characters required).',
    };
  }
  return { valid: true, key: crypto.createHash('sha256').update(trimmed, 'utf8').digest() };
}

export function getEncryptionKeyStatus(): {
  status: 'READY' | 'BLOCKED';
  reason?: string;
} {
  const raw = process.env['SESSION_ENCRYPTION_KEY'];
  const check = validateSessionEncryptionKey(raw);
  if (!check.valid) {
    return { status: 'BLOCKED', reason: check.reason };
  }
  return { status: 'READY' };
}

export function getEncryptionKey(): Buffer {
  const isProd = process.env['NODE_ENV'] === 'production';
  const raw = process.env['SESSION_ENCRYPTION_KEY'];
  const check = validateSessionEncryptionKey(raw);

  if (check.valid && check.key) {
    return check.key;
  }

  // Invalid non-empty keys fail closed in ALL environments (never silently ignored)
  if (raw && raw.trim().length > 0) {
    throw new PersistenceBlockedError(`Invalid SESSION_ENCRYPTION_KEY: ${check.reason}`);
  }

  // Production ALWAYS fails closed when SESSION_ENCRYPTION_KEY is missing
  if (isProd) {
    throw new PersistenceBlockedError(
      'SESSION_ENCRYPTION_KEY is required in NODE_ENV=production.'
    );
  }

  // Explicit opt-in required or ephemeral CSPRNG key strictly scoped to current dev process
  if (!devEphemeralRandomKey) {
    devEphemeralRandomKey = crypto.randomBytes(32);
  }
  return devEphemeralRandomKey;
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
  if (typeof encoded !== 'string' || !encoded.startsWith('v1:')) {
    throw new Error('Plaintext or legacy unencrypted secret rejected; re-authentication required.');
  }
  const parts = encoded.split(':');
  if (parts.length !== 4) {
    throw new Error('Corrupted encrypted secret payload.');
  }
  const key = getEncryptionKey();
  const iv = Buffer.from(parts[1], 'base64');
  const tag = Buffer.from(parts[2], 'base64');
  const ciphertext = Buffer.from(parts[3], 'base64');
  if (iv.length !== 12 || tag.length !== 16) {
    throw new Error('Invalid AES-GCM envelope parameters.');
  }
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

export function parseEncryptedYouTubeSessionRecord(raw: Record<string, unknown>): YouTubeSessionEntry {
  if (typeof raw['accessToken'] === 'string' || typeof raw['refreshToken'] === 'string') {
    throw new Error('Plaintext legacy OAuth token record rejected.');
  }
  if (typeof raw['accessTokenEnc'] !== 'string' || !raw['accessTokenEnc'].startsWith('v1:')) {
    throw new Error('Missing or unencrypted accessTokenEnc in OAuth session.');
  }
  if (
    raw['refreshTokenEnc'] !== undefined &&
    (typeof raw['refreshTokenEnc'] !== 'string' || !raw['refreshTokenEnc'].startsWith('v1:'))
  ) {
    throw new Error('Unencrypted refreshTokenEnc in OAuth session.');
  }
  return {
    ownerUid: String(raw['ownerUid'] || ''),
    accessToken: decryptSecret(raw['accessTokenEnc']),
    ...(typeof raw['refreshTokenEnc'] === 'string'
      ? { refreshToken: decryptSecret(raw['refreshTokenEnc']) }
      : {}),
    expiresAt: Number(raw['expiresAt'] || 0),
    scope: String(raw['scope'] || ''),
    connectedAt: String(raw['connectedAt'] || ''),
  };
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

  // Reports, Quotas & Rate Limits
  saveReport(report: Report): Promise<void>;
  listReportsByOwner(ownerUid: string, limit?: number): Promise<Report[]>;
  consumeDailyQuota(ownerUid: string, quotaType: 'analysis' | 'seo', maxPerDay: number): Promise<void>;
  consumeRateLimit(
    bucketKey: string,
    windowMs: number,
    maxRequests: number
  ): Promise<RateLimitCheckResult>;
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
  rateLimits: Record<string, { count: number; resetAt: number }>;
}

/**
 * AES-256-GCM encrypted local-disk persistence store strictly for explicit dev/preview single-instance mode.
 * Never selected in NODE_ENV=production.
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
    const encHealth = getEncryptionKeyStatus();
    return {
      backend: 'file-encrypted',
      configured: true,
      distributedReady: false,
      status: 'BLOCKED',
      encryptionKeyStatus: encHealth.status,
      reason:
        this.healthReason ||
        'Using single-instance encrypted local disk persistence (preview mode); distributed multi-instance Firestore Admin persistence is unavailable.',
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
      rateLimits: {},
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
        rateLimits: parsed.rateLimits || {},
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
    if (!rec || rec.expiresAt <= Date.now()) return null;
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
    const raw = state.youtubeSessions[sessionId] as unknown as Record<string, unknown> | undefined;
    if (!raw) return null;
    try {
      const parsed = parseEncryptedYouTubeSessionRecord(raw);
      if (parsed.expiresAt <= Date.now() && !parsed.refreshToken) {
        await this.deleteYouTubeSession(sessionId);
        return null;
      }
      return parsed;
    } catch {
      await this.deleteYouTubeSession(sessionId);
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

  async consumeRateLimit(
    bucketKey: string,
    windowMs: number,
    maxRequests: number
  ): Promise<RateLimitCheckResult> {
    return this.runSerialized(async () => {
      const state = await this.readState();
      const now = Date.now();
      for (const [k, v] of Object.entries(state.rateLimits)) {
        if (v.resetAt <= now) delete state.rateLimits[k];
      }
      const existing = state.rateLimits[bucketKey];
      if (!existing || existing.resetAt <= now) {
        state.rateLimits[bucketKey] = { count: 1, resetAt: now + windowMs };
        await this.writeState(state);
        return {
          allowed: true,
          retryAfterSeconds: Math.ceil(windowMs / 1000),
          distributed: false,
          remaining: Math.max(0, maxRequests - 1),
        };
      }
      if (existing.count >= maxRequests) {
        return {
          allowed: false,
          retryAfterSeconds: Math.max(1, Math.ceil((existing.resetAt - now) / 1000)),
          distributed: false,
          remaining: 0,
        };
      }
      existing.count += 1;
      await this.writeState(state);
      return {
        allowed: true,
        retryAfterSeconds: Math.max(1, Math.ceil((existing.resetAt - now) / 1000)),
        distributed: false,
        remaining: Math.max(0, maxRequests - existing.count),
      };
    });
  }
}

/**
 * Distributed multi-instance persistent store backed by Firebase Admin Firestore with atomic transactions,
 * AES-256-GCM encryption for OAuth secrets at rest, and distributed rate limiting.
 */
export class FirestoreAdminPersistenceStore implements PersistenceStore {
  private readonly db: Firestore;

  constructor(db: Firestore) {
    this.db = db;
  }

  getHealthInfo(): PersistenceHealthInfo {
    const encHealth = getEncryptionKeyStatus();
    return {
      backend: 'firestore-admin',
      configured: true,
      distributedReady: encHealth.status === 'READY',
      status: encHealth.status === 'READY' ? 'READY' : 'BLOCKED',
      encryptionKeyStatus: encHealth.status,
      ...(encHealth.reason ? { reason: encHealth.reason } : {}),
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
    try {
      const parsed = parseEncryptedYouTubeSessionRecord(snap.data() as Record<string, unknown>);
      if (parsed.expiresAt <= Date.now() && !parsed.refreshToken) {
        await snap.ref.delete();
        return null;
      }
      return parsed;
    } catch {
      await snap.ref.delete();
      return null;
    }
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

  async consumeRateLimit(
    bucketKey: string,
    windowMs: number,
    maxRequests: number
  ): Promise<RateLimitCheckResult> {
    const docId = crypto.createHash('sha256').update(bucketKey).digest('hex').slice(0, 48);
    const ref = this.db.collection('server_rate_limits').doc(docId);
    const now = Date.now();
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const data = snap.exists ? (snap.data() as { count: number; resetAt: number }) : null;
      if (!data || data.resetAt <= now) {
        tx.set(ref, { count: 1, resetAt: now + windowMs });
        return {
          allowed: true,
          retryAfterSeconds: Math.ceil(windowMs / 1000),
          distributed: true,
          remaining: Math.max(0, maxRequests - 1),
        };
      }
      if (data.count >= maxRequests) {
        return {
          allowed: false,
          retryAfterSeconds: Math.max(1, Math.ceil((data.resetAt - now) / 1000)),
          distributed: true,
          remaining: 0,
        };
      }
      const nextCount = data.count + 1;
      tx.set(ref, { count: nextCount, resetAt: data.resetAt });
      return {
        allowed: true,
        retryAfterSeconds: Math.max(1, Math.ceil((data.resetAt - now) / 1000)),
        distributed: true,
        remaining: Math.max(0, maxRequests - nextCount),
      };
    });
  }
}

/**
 * Strict fail-closed persistence store returning HTTP 503 BLOCKED on any stateful operation.
 */
export class BlockedPersistenceStore implements PersistenceStore {
  private readonly reason: string;
  constructor(reason: string) {
    this.reason = reason;
  }
  getHealthInfo(): PersistenceHealthInfo {
    const encHealth = getEncryptionKeyStatus();
    return {
      backend: 'blocked',
      configured: false,
      distributedReady: false,
      status: 'BLOCKED',
      encryptionKeyStatus: encHealth.status,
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
  async consumeRateLimit(): Promise<RateLimitCheckResult> {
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

export interface PersistenceResolutionOptions {
  nodeEnv?: string;
  allowLocalDiskPersistence?: boolean;
  firebaseProjectId?: string;
  probeFirestore?: () => Promise<Firestore>;
  localFilePath?: string;
}

/**
 * Pure, testable fail-closed persistence resolver:
 * - Production (`NODE_ENV === 'production'`): NEVER falls back to EncryptedFilePersistenceStore.
 *   Requires valid SESSION_ENCRYPTION_KEY, Firebase projectId, and verified Firestore Admin connectivity.
 * - Development (`NODE_ENV !== 'production'`): fails closed with BlockedPersistenceStore unless
 *   explicitly permitted via `ALLOW_LOCAL_DISK_PERSISTENCE=1` preview mode.
 */
export async function resolvePersistenceStoreWithOptions(
  opts: PersistenceResolutionOptions = {}
): Promise<PersistenceStore> {
  const isProd = (opts.nodeEnv ?? process.env['NODE_ENV']) === 'production';
  if (isProd && (opts.allowLocalDiskPersistence || process.env['ALLOW_LOCAL_DISK_PERSISTENCE'] === '1')) {
    console.warn('[Security] Ignoring ALLOW_LOCAL_DISK_PERSISTENCE=1 because NODE_ENV=production.');
  }
  const cfg = getServerConfig();
  const projectId =
    opts.firebaseProjectId !== undefined ? opts.firebaseProjectId : cfg.firebaseProjectId;

  const rawEncKey = process.env['SESSION_ENCRYPTION_KEY'];
  const encCheck = validateSessionEncryptionKey(rawEncKey);
  if (isProd && !encCheck.valid) {
    return new BlockedPersistenceStore(
      `Production persistence BLOCKED: ${encCheck.reason || 'SESSION_ENCRYPTION_KEY missing or weak.'}`
    );
  }
  if (!isProd && rawEncKey && rawEncKey.trim().length > 0 && !encCheck.valid) {
    return new BlockedPersistenceStore(
      `Persistence BLOCKED: invalid SESSION_ENCRYPTION_KEY (${encCheck.reason}).`
    );
  }

  if (!projectId) {
    if (isProd) {
      return new BlockedPersistenceStore(
        'Production persistence BLOCKED: Firebase project configuration is missing.'
      );
    }
    const allowLocal =
      opts.allowLocalDiskPersistence ?? process.env['ALLOW_LOCAL_DISK_PERSISTENCE'] === '1';
    if (allowLocal) {
      return new EncryptedFilePersistenceStore(
        opts.localFilePath || DEFAULT_LOCAL_PERSISTENCE_PATH,
        'Preview mode using single-instance local encrypted file storage (Firebase project missing).'
      );
    }
    return new BlockedPersistenceStore(
      'Development persistence BLOCKED: Firebase project missing and ALLOW_LOCAL_DISK_PERSISTENCE is not enabled.'
    );
  }

  try {
    let db: Firestore;
    if (opts.probeFirestore) {
      db = await opts.probeFirestore();
    } else {
      const adminApp = getFirebaseAdminApp();
      if (!adminApp) {
        throw new Error('Firebase Admin app could not be initialized.');
      }
      const dbId = getFirestoreDatabaseId();
      db = dbId ? getFirestore(adminApp, dbId) : getFirestore(adminApp);
      await db.collection('_health_probe').doc('check').get();
    }
    return new FirestoreAdminPersistenceStore(db);
  } catch (err) {
    const reason = `Firebase Admin Firestore connectivity unavailable (${err instanceof Error ? err.message : 'PERMISSION_DENIED'}).`;
    if (isProd) {
      return new BlockedPersistenceStore(`Production persistence BLOCKED: ${reason}`);
    }
    const allowLocal =
      opts.allowLocalDiskPersistence ?? process.env['ALLOW_LOCAL_DISK_PERSISTENCE'] === '1';
    if (allowLocal) {
      return new EncryptedFilePersistenceStore(
        opts.localFilePath || DEFAULT_LOCAL_PERSISTENCE_PATH,
        reason
      );
    }
    return new BlockedPersistenceStore(
      `${reason} Set ALLOW_LOCAL_DISK_PERSISTENCE=1 only for local single-instance preview.`
    );
  }
}

export async function resolveRuntimePersistenceStore(): Promise<PersistenceStore> {
  if (cachedStore) return cachedStore;
  if (cachedProbePromise) return cachedProbePromise;

  cachedProbePromise = (async () => {
    cachedStore = await resolvePersistenceStoreWithOptions();
    return cachedStore;
  })();

  return cachedProbePromise;
}

export function resetCachedPersistenceStoreForTests(): void {
  cachedStore = null;
  cachedProbePromise = null;
  devEphemeralRandomKey = null;
}
