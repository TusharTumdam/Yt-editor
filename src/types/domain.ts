export type SupportedLanguage = 'en' | 'hi' | 'hinglish';
export type TargetRegion = 'IN' | 'US' | 'BOTH';
export type VideoFormat = 'shorts' | 'long';
export type AnalysisStatus = 'UPLOADED' | 'PROCESSING' | 'ANALYZED' | 'FAILED' | 'BLOCKED';
export type EpistemicCategory =
  | 'DIRECTLY_MEASURED'
  | 'AI_QUALITATIVE_JUDGMENT'
  | 'ESTIMATE'
  | 'UNAVAILABLE';
export type ConfidenceLevel = 'LOW' | 'MEDIUM' | 'HIGH' | 'UNAVAILABLE';
export type SeverityLevel = 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW';
export type TestStatus = 'PASS' | 'FAIL' | 'BLOCKED' | 'NOT_TESTED';

export interface UserProfile {
  id: string;
  ownerId: string;
  displayName: string;
  email?: string;
  preferredLanguage: SupportedLanguage;
  targetRegion: TargetRegion;
  createdAt: string;
  updatedAt: string;
}

export interface Channel {
  id: string;
  ownerId: string;
  youtubeChannelId: string;
  title: string;
  handle?: string;
  description?: string;
  thumbnailUrl?: string;
  subscriberCount: number;
  videoCount: number;
  viewCount: number;
  country?: string;
  createdAt: string;
  updatedAt: string;
}

export interface Video {
  id: string;
  ownerId: string;
  channelId?: string;
  source: 'youtube' | 'upload';
  youtubeVideoId?: string;
  title: string;
  description?: string;
  durationSeconds: number;
  format: VideoFormat;
  language: SupportedLanguage;
  fileName?: string;
  fileSizeBytes?: number;
  mimeType?: string;
  sha256?: string;
  uploadStatus: AnalysisStatus;
  publishedAt?: string;
  viewCount?: number;
  likeCount?: number;
  commentCount?: number;
  createdAt: string;
  updatedAt: string;
}

export interface TimestampedEvidence {
  timestamp: string;
  observation: string;
  category: EpistemicCategory;
  severity?: SeverityLevel;
}

export interface ImprovementSuggestion {
  id: string;
  title: string;
  category: 'HOOK' | 'PACING' | 'DIALOGUE' | 'AUDIO' | 'VISUAL' | 'EDITING' | 'STORYTELLING' | 'SUBTITLES' | 'SEO';
  severity: SeverityLevel;
  timestamp: string;
  evidence: string;
  actionableFix: string;
  epistemicType: EpistemicCategory;
}

export interface AnalysisSection {
  score: number | null;
  summary: string;
  findings: string[];
  timestamped_observations?: string[];
  actionable_feedback?: string[];
  toReach100?: string[];
  epistemicType: EpistemicCategory;
}

export interface StructuredVideoAnalysisPayload {
  video_metadata: {
    title: string;
    duration_seconds: number;
    format: VideoFormat;
    language: SupportedLanguage;
    sha256?: string;
    measured_resolution?: string;
    processing_mode: 'FULL_VIDEO_GEMINI' | 'SAMPLED_FRAMES_FALLBACK' | 'METADATA_ONLY';
  };
  scene_analysis: AnalysisSection;
  dialogue_analysis: AnalysisSection;
  audio_analysis: AnalysisSection;
  visual_quality: AnalysisSection;
  editing_quality: AnalysisSection;
  storytelling_quality: AnalysisSection;
  hook_strength: AnalysisSection;
  pacing_analysis: AnalysisSection;
  subtitle_analysis: AnalysisSection;
  improvement_suggestions: ImprovementSuggestion[];
  severity: SeverityLevel;
  timestamps: TimestampedEvidence[];
  evidence: TimestampedEvidence[];
  confidence: ConfidenceLevel;
  limitations: string[];
}

export interface VideoAnalysis {
  id: string;
  ownerId: string;
  videoId: string;
  version: number;
  status: AnalysisStatus;
  modelUsed: string;
  processingMode: 'FULL_VIDEO_GEMINI' | 'SAMPLED_FRAMES_FALLBACK' | 'METADATA_ONLY';
  overallScore?: number;
  confidence: ConfidenceLevel;
  summary: string;
  videoMetadata?: StructuredVideoAnalysisPayload['video_metadata'];
  sceneAnalysis?: AnalysisSection;
  dialogueAnalysis?: AnalysisSection;
  audioAnalysis?: AnalysisSection;
  visualQuality?: AnalysisSection;
  editingQuality?: AnalysisSection;
  storytellingQuality?: AnalysisSection;
  hookStrength?: AnalysisSection;
  pacingAnalysis?: AnalysisSection;
  subtitleAnalysis?: AnalysisSection;
  improvementSuggestions?: ImprovementSuggestion[];
  evidence?: TimestampedEvidence[];
  limitations: string[];
  createdAt: string;
  updatedAt: string;
}

export interface ChannelAudit {
  id: string;
  ownerId: string;
  channelId: string;
  status: 'COMPLETED' | 'BLOCKED' | 'FAILED';
  overallHealthScore?: number;
  shortsRatio?: number;
  avgDurationSeconds?: number;
  findingsCount?: number;
  summary: string;
  recommendations: string[];
  limitations: string[];
  createdAt: string;
  updatedAt: string;
}

export interface VideoComparison {
  id: string;
  ownerId: string;
  targetVideoId: string;
  baselineVideoId: string;
  comparisonType: 'unpublished_vs_published' | 'published_vs_best' | 'version_diff';
  repeatedMistakes: string[];
  improvementsMade: string[];
  unresolvedProblems: string[];
  summary: string;
  limitations: string[];
  createdAt: string;
  updatedAt: string;
}

export interface ImprovementHistory {
  id: string;
  ownerId: string;
  videoId: string;
  analysisId?: string;
  version: number;
  actionTitle: string;
  category: string;
  status: 'OPEN' | 'IN_PROGRESS' | 'APPLIED' | 'VERIFIED';
  notes?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ActualPerformance {
  id: string;
  ownerId: string;
  videoId: string;
  youtubeVideoId: string;
  snapshotDate: string;
  views: number;
  likes?: number;
  comments?: number;
  impressions?: number;
  ctrPercent?: number;
  avgViewDurationSeconds?: number;
  retentionPercent?: number;
  trafficSourceSummary?: string;
  dataAvailability: 'MEASURED' | 'PARTIAL' | 'UNAVAILABLE';
  createdAt: string;
  updatedAt: string;
}

export interface Report {
  id: string;
  ownerId: string;
  videoId: string;
  analysisId: string;
  videoTitle: string;
  overallScore?: number;
  strengths: string[];
  weaknesses: string[];
  timestampedIssues: string[];
  priorityImprovements: string[];
  comparisonSummary?: string;
  dataLimitations: string[];
  recommendedNextSteps: string[];
  createdAt: string;
  updatedAt: string;
}

export interface UserSettings {
  id: string;
  ownerId: string;
  preferredLanguage: SupportedLanguage;
  targetAudience: TargetRegion;
  defaultFormat: 'shorts' | 'long' | 'auto';
  allowExternalVideoProcessing: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface SystemHealthStatus {
  status: 'ok' | 'degraded';
  timestamp: string;
  server: {
    uptimeSeconds: number;
    nodeVersion: string;
  };
  integrations: {
    gemini: {
      configured: boolean;
      status: 'READY' | 'BLOCKED';
      model: string;
      missingVars: string[];
    };
    youtubeOAuth: {
      configured: boolean;
      status: 'READY' | 'BLOCKED';
      missingVars: string[];
      redirectUri: string;
    };
    firebase: {
      configured: boolean;
      status: 'READY' | 'FALLBACK_INDEXEDDB';
      projectId?: string;
    };
    persistence?: {
      backend: string;
      configured: boolean;
      distributedReady: boolean;
      status: 'READY' | 'BLOCKED';
      encryptionKeyStatus?: 'READY' | 'BLOCKED';
      reason?: string;
    };
    encryption?: {
      configured: boolean;
      status: 'READY' | 'BLOCKED';
      reason?: string;
    };
    rateLimiting?: {
      mode: 'firestore-distributed' | 'process-local-memory' | 'blocked';
      distributedReady: boolean;
      status: 'READY' | 'BLOCKED';
      reason?: string;
    };
  };
}

export type AppPageId =
  | 'dashboard'
  | 'connect-youtube'
  | 'channel-overview'
  | 'channel-audit'
  | 'my-videos'
  | 'video-analyzer'
  | 'check-next-video'
  | 'comparison'
  | 'audience-intelligence'
  | 'seo-studio'
  | 'next-video-planner'
  | 'reports'
  | 'settings';
