import { useCallback, useEffect, useState } from 'react';
import type { User } from 'firebase/auth';
import {
  getActiveOwnerId,
  getActiveStorageMode,
  listRecords,
  saveRecord,
  type StorageBackendMode,
} from '../services/db/repository.ts';
import { subscribeToAuth, testFirestoreConnection } from '../services/firebase.ts';
import { youtubeFetch } from '../services/youtubeSession.ts';
import type {
  ActualPerformance,
  Channel,
  ChannelAudit,
  ImprovementHistory,
  Report,
  SystemHealthStatus,
  UserSettings,
  Video,
  VideoAnalysis,
  VideoComparison,
} from '../types/domain.ts';

export interface YouTubeConnectionState {
  configured: boolean;
  connected: boolean;
  status: 'BLOCKED' | 'CONNECTED' | 'DISCONNECTED';
  scopes: string[];
  connectedAt: string | null;
  expiresAt: number | null;
  missingVars: string[];
}

export function useCreatorStore() {
  const [firebaseUser, setFirebaseUser] = useState<User | null>(null);
  const [storageMode, setStorageMode] = useState<StorageBackendMode>(getActiveStorageMode());
  const [health, setHealth] = useState<SystemHealthStatus | null>(null);
  const [ytStatus, setYtStatus] = useState<YouTubeConnectionState>({
    configured: false,
    connected: false,
    status: 'BLOCKED',
    scopes: [],
    connectedAt: null,
    expiresAt: null,
    missingVars: ['YOUTUBE_CLIENT_ID', 'YOUTUBE_CLIENT_SECRET'],
  });

  const [channels, setChannels] = useState<Channel[]>([]);
  const [videos, setVideos] = useState<Video[]>([]);
  const [analyses, setAnalyses] = useState<VideoAnalysis[]>([]);
  const [audits, setAudits] = useState<ChannelAudit[]>([]);
  const [comparisons, setComparisons] = useState<VideoComparison[]>([]);
  const [improvements, setImprovements] = useState<ImprovementHistory[]>([]);
  const [performances, setPerformances] = useState<ActualPerformance[]>([]);
  const [reports, setReports] = useState<Report[]>([]);
  const [settings, setSettings] = useState<UserSettings>({
    id: 'local_creator',
    ownerId: 'local_creator',
    preferredLanguage: 'en',
    targetAudience: 'BOTH',
    defaultFormat: 'auto',
    allowExternalVideoProcessing: false,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  const [loading, setLoading] = useState(true);
  const [dbError, setDbError] = useState<string | null>(null);

  const refreshSystemStatus = useCallback(async () => {
    try {
      const [hResp, ytResp] = await Promise.all([
        fetch('/api/health', { credentials: 'include' }),
        youtubeFetch('/api/youtube/status'),
      ]);
      if (hResp.ok) {
        setHealth((await hResp.json()) as SystemHealthStatus);
      }
      if (ytResp.ok) {
        setYtStatus((await ytResp.json()) as YouTubeConnectionState);
      }
    } catch {
      // Handled gracefully in UI
    }
  }, []);

  const refreshDatabase = useCallback(async () => {
    setLoading(true);
    setDbError(null);
    const mode = getActiveStorageMode();
    const ownerId = getActiveOwnerId();
    setStorageMode(mode);

    try {
      const [ch, vid, ana, aud, cmp, imp, perf, rep, cfgList] = await Promise.all([
        listRecords('channels', 10),
        listRecords('videos', 50),
        listRecords('video_analyses', 50),
        listRecords('channel_audits', 20),
        listRecords('video_comparisons', 30),
        listRecords('improvement_history', 50),
        listRecords('actual_performance', 50),
        listRecords('reports', 50),
        listRecords('settings', 5),
      ]);

      setChannels(ch);
      setVideos(vid);
      setAnalyses(ana);
      setAudits(aud);
      setComparisons(cmp);
      setImprovements(imp);
      setPerformances(perf);
      setReports(rep);

      if (cfgList.length > 0) {
        setSettings(cfgList[0]);
      } else {
        const now = new Date().toISOString();
        setSettings({
          id: ownerId,
          ownerId,
          preferredLanguage: 'en',
          targetAudience: 'BOTH',
          defaultFormat: 'auto',
          allowExternalVideoProcessing: false,
          createdAt: now,
          updatedAt: now,
        });
      }
    } catch (err) {
      setDbError(err instanceof Error ? err.message : 'Failed to load persisted workspace records.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    testFirestoreConnection().catch(() => {});
    refreshSystemStatus();
    const unsub = subscribeToAuth((user) => {
      setFirebaseUser(user);
      refreshDatabase();
    });
    return unsub;
  }, [refreshSystemStatus, refreshDatabase]);

  const updateUserSettings = useCallback(
    async (partial: Partial<Pick<UserSettings, 'preferredLanguage' | 'targetAudience' | 'defaultFormat' | 'allowExternalVideoProcessing'>>) => {
      const ownerId = getActiveOwnerId();
      const now = new Date().toISOString();
      const next: UserSettings = {
        ...settings,
        ...partial,
        id: ownerId,
        ownerId,
        updatedAt: now,
      };
      const saved = await saveRecord('settings', next);
      setSettings(saved);
      return saved;
    },
    [settings]
  );

  return {
    firebaseUser,
    storageMode,
    health,
    ytStatus,
    channels,
    videos,
    analyses,
    audits,
    comparisons,
    improvements,
    performances,
    reports,
    settings,
    loading,
    dbError,
    refreshSystemStatus,
    refreshDatabase,
    updateUserSettings,
  };
}
