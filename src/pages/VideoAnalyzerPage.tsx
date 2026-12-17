import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  FileVideo,
  Link2,
  Play,
  ShieldCheck,
  Sparkles,
  Trash2,
  UploadCloud,
  X,
  Youtube,
} from 'lucide-react';
import { EpistemicLabel, StatusIndicator } from '../components/StatusPrimitives.tsx';
import { buildReportFromAnalysis } from '../lib/reportExport.ts';
import {
  MAX_INLINE_GEMINI_BYTES,
  buildCanonicalYouTubeWatchUrl,
  computeEvidenceBasedOverallScore,
  extractYouTubeVideoId,
  sanitizeId,
  validateVideoFileInput,
} from '../lib/validators.ts';
import { getActiveOwnerId, saveRecord } from '../services/db/repository.ts';
import { getFirebaseIdToken } from '../services/firebase.ts';
import { youtubeFetch } from '../services/youtubeSession.ts';
import type {
  AnalysisStatus,
  SupportedLanguage,
  TargetRegion,
  UserSettings,
  Video,
  VideoAnalysis,
  VideoFormat,
} from '../types/domain.ts';

interface VideoAnalyzerPageProps {
  settings: UserSettings;
  analyses: VideoAnalysis[];
  videos: Video[];
  initialVideoId?: string | null;
  onConsumeInitialVideo?: () => void;
  onRefreshDb: () => Promise<void>;
}

interface UploadReceipt {
  uploadId: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  durationSeconds: number;
  format: VideoFormat;
}

async function detectBrowserVideoDuration(file: File): Promise<number> {
  return new Promise((resolve) => {
    const videoEl = document.createElement('video');
    videoEl.preload = 'metadata';
    const objUrl = URL.createObjectURL(file);
    const timeout = window.setTimeout(() => {
      URL.revokeObjectURL(objUrl);
      resolve(0);
    }, 5000);

    videoEl.onloadedmetadata = () => {
      window.clearTimeout(timeout);
      const dur = Number.isFinite(videoEl.duration) ? Math.round(videoEl.duration * 100) / 100 : 0;
      URL.revokeObjectURL(objUrl);
      resolve(dur);
    };
    videoEl.onerror = () => {
      window.clearTimeout(timeout);
      URL.revokeObjectURL(objUrl);
      resolve(0);
    };
    videoEl.src = objUrl;
  });
}

async function sampleRepresentativeFrames(
  file: File,
  durationSeconds: number,
  maxFrames = 5
): Promise<Array<{ timestamp: string; mimeType: string; base64Data: string }>> {
  if (durationSeconds <= 0) return [];
  const frames: Array<{ timestamp: string; mimeType: string; base64Data: string }> = [];
  const videoEl = document.createElement('video');
  videoEl.muted = true;
  videoEl.playsInline = true;
  const objUrl = URL.createObjectURL(file);

  try {
    await new Promise<void>((resolve, reject) => {
      videoEl.onloadeddata = () => resolve();
      videoEl.onerror = () => reject(new Error('Could not decode video frames in browser.'));
      videoEl.src = objUrl;
    });

    const canvas = document.createElement('canvas');
    const width = Math.min(640, videoEl.videoWidth || 640);
    const height = Math.round((width / (videoEl.videoWidth || 16)) * (videoEl.videoHeight || 9));
    canvas.width = width;
    canvas.height = Math.max(180, height);
    const ctx = canvas.getContext('2d');
    if (!ctx) return [];

    const fractions = [0.02, 0.15, 0.4, 0.7, 0.92].slice(0, maxFrames);
    for (const frac of fractions) {
      const targetTime = Math.min(durationSeconds - 0.1, Math.max(0, durationSeconds * frac));
      await new Promise<void>((resolve) => {
        videoEl.onseeked = () => resolve();
        videoEl.currentTime = targetTime;
      });
      ctx.drawImage(videoEl, 0, 0, canvas.width, canvas.height);
      const dataUrl = canvas.toDataURL('image/jpeg', 0.72);
      const base64Data = dataUrl.split(',')[1] || '';
      const mins = Math.floor(targetTime / 60);
      const secs = Math.floor(targetTime % 60);
      frames.push({
        timestamp: `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`,
        mimeType: 'image/jpeg',
        base64Data,
      });
    }
    return frames;
  } catch {
    return [];
  } finally {
    URL.revokeObjectURL(objUrl);
  }
}

export function VideoAnalyzerPage({
  settings,
  analyses,
  videos,
  initialVideoId,
  onConsumeInitialVideo,
  onRefreshDb,
}: VideoAnalyzerPageProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const xhrRef = useRef<XMLHttpRequest | null>(null);

  const analysisSeqRef = useRef(0);
  const ytMetaSeqRef = useRef(0);
  const filePickSeqRef = useRef(0);
  const userEditedMetaRef = useRef(false);
  const hasUserInteractedRef = useRef(false);
  const lastYoutubeIdRef = useRef<string | null>(null);
  const silentAbortRef = useRef(false);

  const [selectedLibraryVideoId, setSelectedLibraryVideoId] = useState<string>('');
  const [youtubeInput, setYoutubeInput] = useState<string>('');
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [transcriptSnippet, setTranscriptSnippet] = useState('');
  const [language, setLanguage] = useState<SupportedLanguage>(settings.preferredLanguage);
  const [targetRegion, setTargetRegion] = useState<TargetRegion>(settings.targetAudience);
  const [approvedExternal, setApprovedExternal] = useState(settings.allowExternalVideoProcessing);
  const [loadingYoutubeMeta, setLoadingYoutubeMeta] = useState(false);

  useEffect(() => {
    setLanguage(settings.preferredLanguage);
    setTargetRegion(settings.targetAudience);
    setApprovedExternal(settings.allowExternalVideoProcessing);
  }, [
    settings.preferredLanguage,
    settings.targetAudience,
    settings.allowExternalVideoProcessing,
  ]);

  const [clientDuration, setClientDuration] = useState<number>(0);
  const [uploadProgress, setUploadProgress] = useState<number>(0);
  const [uploading, setUploading] = useState(false);
  const [uploadReceipt, setUploadReceipt] = useState<UploadReceipt | null>(null);
  const [jobStatus, setJobStatus] = useState<AnalysisStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  const findBestAnalysisForVideo = (targetVideoId: string): VideoAnalysis | null => {
    const matching = analyses
      .filter((a) => a.videoId === targetVideoId && a.status === 'ANALYZED')
      .sort((a, b) => (b.version || 0) - (a.version || 0));
    return matching.find((a) => a.processingMode !== 'METADATA_ONLY') || matching[0] || null;
  };

  const [activeAnalysis, setActiveAnalysis] = useState<VideoAnalysis | null>(
    analyses.find((a) => a.status === 'ANALYZED' && a.processingMode !== 'METADATA_ONLY') ||
      analyses.find((a) => a.status === 'ANALYZED') ||
      null
  );

  // Sync initial activeAnalysis if analyses load asynchronously after mount before user interacts
  useEffect(() => {
    if (hasUserInteractedRef.current || activeAnalysis || analyses.length === 0) return;
    const best =
      analyses.find((a) => a.status === 'ANALYZED' && a.processingMode !== 'METADATA_ONLY') ||
      analyses.find((a) => a.status === 'ANALYZED') ||
      null;
    if (best) setActiveAnalysis(best);
  }, [analyses, activeAnalysis]);

  const handleCopyText = async (key: string, text: string) => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
      }
      setCopiedKey(key);
      if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopiedKey(null), 2000);
    } catch {
      setError('Could not access clipboard. Please copy the text manually.');
    }
  };

  const syncedYoutubeVideos = videos.filter((v) => v.source === 'youtube' && Boolean(v.youtubeVideoId));
  const validYoutubeId = extractYouTubeVideoId(youtubeInput);
  const hasInvalidYoutubeInput = youtubeInput.trim().length > 0 && !validYoutubeId;

  const cancelActiveUpload = async (silent = false) => {
    if (xhrRef.current) {
      silentAbortRef.current = silent;
      xhrRef.current.abort();
      xhrRef.current = null;
    }
    if (uploadReceipt) {
      const stagedId = uploadReceipt.uploadId;
      setUploadReceipt(null);
      if (!silent) setJobStatus(null);
      await youtubeFetch(`/api/video/upload/${stagedId}`, {
        method: 'DELETE',
      }).catch(() => {});
    }
  };

  const applyLibraryVideoSelection = (video: Video | undefined) => {
    hasUserInteractedRef.current = true;
    analysisSeqRef.current += 1;
    ytMetaSeqRef.current += 1;
    filePickSeqRef.current += 1;
    userEditedMetaRef.current = false;
    setLoadingYoutubeMeta(false);
    setError(null);
    setJobStatus(null);
    void cancelActiveUpload(true);
    setSelectedFile(null);
    setUploadReceipt(null);
    setTranscriptSnippet('');
    if (fileInputRef.current) fileInputRef.current.value = '';

    if (!video) {
      setSelectedLibraryVideoId('');
      setYoutubeInput('');
      lastYoutubeIdRef.current = null;
      setTitle('');
      setDescription('');
      setLanguage(settings.preferredLanguage);
      setClientDuration(0);
      setActiveAnalysis(null);
      return;
    }

    setSelectedLibraryVideoId(video.id);
    setTitle(video.title || '');
    setDescription(video.description || '');
    setLanguage(video.language || settings.preferredLanguage);
    setClientDuration(video.durationSeconds || 0);
    setYoutubeInput(
      video.youtubeVideoId ? buildCanonicalYouTubeWatchUrl(video.youtubeVideoId) : ''
    );
    lastYoutubeIdRef.current = video.youtubeVideoId || null;
    setActiveAnalysis(findBestAnalysisForVideo(video.id));
  };

  const handleYoutubeInputChange = (nextValue: string) => {
    hasUserInteractedRef.current = true;
    setYoutubeInput(nextValue);
    setError(null);
    setJobStatus(null);

    if (selectedFile || uploadReceipt || uploading) {
      void cancelActiveUpload(true);
      setSelectedFile(null);
      setUploadReceipt(null);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }

    const nextId = extractYouTubeVideoId(nextValue);
    if (nextId && nextId === lastYoutubeIdRef.current) {
      return;
    }

    lastYoutubeIdRef.current = nextId;
    analysisSeqRef.current += 1;
    const metaSeq = ++ytMetaSeqRef.current;
    userEditedMetaRef.current = false;

    const libMatch = nextId
      ? syncedYoutubeVideos.find((v) => v.youtubeVideoId === nextId)
      : undefined;

    if (libMatch) {
      setLoadingYoutubeMeta(false);
      setSelectedLibraryVideoId(libMatch.id);
      setTitle(libMatch.title || '');
      setDescription(libMatch.description || '');
      setLanguage(libMatch.language || settings.preferredLanguage);
      setClientDuration(libMatch.durationSeconds || 0);
      setTranscriptSnippet('');
      setActiveAnalysis(findBestAnalysisForVideo(libMatch.id));
      return;
    }

    setSelectedLibraryVideoId('');
    setTitle('');
    setDescription('');
    setTranscriptSnippet('');
    setClientDuration(0);
    setLanguage(settings.preferredLanguage);
    setActiveAnalysis(nextId ? findBestAnalysisForVideo(`yt_${nextId}`) : null);

    if (!nextId) {
      setLoadingYoutubeMeta(false);
      return;
    }

    setLoadingYoutubeMeta(true);
    void youtubeFetch(`/api/youtube/video-info?videoId=${encodeURIComponent(nextId)}`)
      .then(async (resp) => {
        if (!resp.ok) return null;
        return (await resp.json()) as {
          title?: string;
          description?: string;
          durationSeconds?: number;
        };
      })
      .then((meta) => {
        if (ytMetaSeqRef.current !== metaSeq || !meta) return;
        if (!userEditedMetaRef.current) {
          if (meta.title) setTitle(meta.title);
          if (meta.description) setDescription(meta.description);
        }
        if (typeof meta.durationSeconds === 'number' && meta.durationSeconds > 0) {
          setClientDuration(meta.durationSeconds);
        }
      })
      .catch(() => {})
      .finally(() => {
        if (ytMetaSeqRef.current === metaSeq) {
          setLoadingYoutubeMeta(false);
        }
      });
  };

  useEffect(() => {
    if (!initialVideoId) return;
    const match = videos.find((v) => v.id === initialVideoId);
    if (match) {
      applyLibraryVideoSelection(match);
    }
    onConsumeInitialVideo?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialVideoId, videos]);

  const handleFilePicked = async (e: React.ChangeEvent<HTMLInputElement>) => {
    hasUserInteractedRef.current = true;
    ytMetaSeqRef.current += 1;
    analysisSeqRef.current += 1;
    const pickSeq = ++filePickSeqRef.current;
    setLoadingYoutubeMeta(false);
    setError(null);
    void cancelActiveUpload(true);
    setUploadReceipt(null);
    setJobStatus(null);
    const file = e.target.files?.[0];
    if (!file) return;

    const validation = validateVideoFileInput({
      fileName: file.name,
      mimeType: file.type,
      sizeBytes: file.size,
    });
    if (!validation.valid) {
      setError(validation.error || 'Invalid video file.');
      setSelectedFile(null);
      return;
    }

    // Clear previous video's metadata/URL/report so two videos never mix
    userEditedMetaRef.current = false;
    lastYoutubeIdRef.current = null;
    setSelectedLibraryVideoId('');
    setYoutubeInput('');
    setDescription('');
    setTranscriptSnippet('');
    setActiveAnalysis(null);
    setClientDuration(0);

    setSelectedFile(file);
    setTitle(file.name.replace(/\.(mp4|mov|webm)$/i, ''));

    const dur = await detectBrowserVideoDuration(file);
    if (filePickSeqRef.current === pickSeq) {
      setClientDuration(dur);
    }
  };

  const uploadFileToServer = (
    file: File,
    dur: number,
    existingVideo?: Video
  ): Promise<UploadReceipt> => {
    return new Promise(async (resolve, reject) => {
      setError(null);
      setUploading(true);
      setUploadProgress(0);

      try {
        const initResp = await youtubeFetch('/api/video/upload/init', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            fileName: file.name,
            fileSize: file.size,
            mimeType: file.type,
            durationSeconds: dur,
          }),
        });
        if (!initResp.ok) {
          const errData = await initResp.json().catch(() => ({}));
          throw new Error(errData.error || `Upload initialization failed (HTTP ${initResp.status} ${initResp.statusText})`);
        }
        const { uploadId, chunkSize } = await initResp.json();
        const totalChunks = Math.max(1, Math.ceil(file.size / chunkSize));

        for (let i = 0; i < totalChunks; i++) {
          const start = i * chunkSize;
          const end = Math.min(file.size, start + chunkSize);
          const chunkBlob = file.slice(start, end);

          const formData = new FormData();
          formData.append('chunk', chunkBlob, file.name);
          formData.append('uploadId', uploadId);
          formData.append('chunkIndex', String(i));
          formData.append('totalChunks', String(totalChunks));

          const chunkResp = await youtubeFetch('/api/video/upload/chunk', {
            method: 'POST',
            body: formData,
          });
          if (!chunkResp.ok) {
            const errData = await chunkResp.json().catch(() => ({}));
            throw new Error(errData.error || `Chunk ${i + 1}/${totalChunks} upload failed (HTTP ${chunkResp.status})`);
          }
          setUploadProgress(Math.round(((i + 1) / totalChunks) * 100));
        }

        const completeResp = await youtubeFetch('/api/video/upload/complete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            uploadId,
            fileName: file.name,
            mimeType: file.type,
            sizeBytes: file.size,
            durationSeconds: dur,
            totalChunks,
          }),
        });
        if (!completeResp.ok) {
          const errData = await completeResp.json().catch(() => ({}));
          throw new Error(errData.error || `Upload completion failed (HTTP ${completeResp.status} ${completeResp.statusText})`);
        }

        const resp = await completeResp.json() as UploadReceipt;
        setUploading(false);
        setUploadReceipt(resp);
        setJobStatus('UPLOADED');

        const ownerId = getActiveOwnerId();
        const now = new Date().toISOString();

        if (existingVideo) {
          await saveRecord('videos', {
            ...existingVideo,
            title: (title.trim() || existingVideo.title).slice(0, 200),
            description: (description || existingVideo.description || '').slice(0, 5000),
            durationSeconds: resp.durationSeconds || dur || existingVideo.durationSeconds,
            format: resp.format || existingVideo.format,
            language,
            fileName: resp.fileName,
            fileSizeBytes: resp.sizeBytes,
            mimeType: resp.mimeType,
            sha256: resp.sha256,
            updatedAt: now,
          });
        } else {
          await saveRecord('videos', {
            id: resp.uploadId,
            ownerId,
            source: 'upload',
            title: (title.trim() || resp.fileName).slice(0, 200),
            description: description.slice(0, 5000),
            durationSeconds: resp.durationSeconds || dur,
            format: resp.format,
            language,
            fileName: resp.fileName,
            fileSizeBytes: resp.sizeBytes,
            mimeType: resp.mimeType,
            sha256: resp.sha256,
            uploadStatus: 'UPLOADED',
            createdAt: now,
            updatedAt: now,
          });
        }
        await onRefreshDb();
        resolve(resp);
      } catch (err) {
        setUploading(false);
        const msg = err instanceof Error ? err.message : 'Video upload failed due to network or server error.';
        setJobStatus('FAILED');
        setError(msg);
        reject(new Error(msg));
      }
    });
  };

  const handleUploadFile = async () => {
    if (!selectedFile) return;
    const existingLibVideo = selectedLibraryVideoId
      ? videos.find((v) => v.id === selectedLibraryVideoId)
      : undefined;
    await uploadFileToServer(selectedFile, clientDuration, existingLibVideo).catch(() => {});
  };

  const handleCancelUpload = async () => {
    await cancelActiveUpload(false);
  };

  const handleClearSelectedFile = async () => {
    await cancelActiveUpload(true);
    setSelectedFile(null);
    setTitle(
      selectedLibraryVideoId
        ? videos.find((v) => v.id === selectedLibraryVideoId)?.title || ''
        : ''
    );
    setClientDuration(
      selectedLibraryVideoId
        ? videos.find((v) => v.id === selectedLibraryVideoId)?.durationSeconds || 0
        : 0
    );
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const handleRunAnalysis = async () => {
    const isLocalFileMode = Boolean(selectedFile || uploadReceipt);
    if (hasInvalidYoutubeInput && !isLocalFileMode) {
      setError('Enter a valid YouTube video URL/ID or upload a local .mp4/.mov video file.');
      return;
    }

    hasUserInteractedRef.current = true;
    const reqSeq = ++analysisSeqRef.current;
    setError(null);
    setJobStatus('PROCESSING');

    // Never match a synced YouTube library doc when analyzing a local upload file
    const existingLibVideo = !isLocalFileMode
      ? (selectedLibraryVideoId && videos.find((v) => v.id === selectedLibraryVideoId)) ||
        (validYoutubeId ? videos.find((v) => v.youtubeVideoId === validYoutubeId) : undefined)
      : undefined;

    try {
      // Automatically upload & stage a chosen local file if user clicked Run without Step 1
      let effectiveReceipt = uploadReceipt;
      if (selectedFile && !effectiveReceipt) {
        effectiveReceipt = await uploadFileToServer(selectedFile, clientDuration, existingLibVideo);
      }
      if (reqSeq !== analysisSeqRef.current) return;

      let sampledFrames: Array<{ timestamp: string; mimeType: string; base64Data: string }> | undefined;
      if (selectedFile && selectedFile.size > MAX_INLINE_GEMINI_BYTES) {
        sampledFrames = await sampleRepresentativeFrames(
          selectedFile,
          effectiveReceipt?.durationSeconds || clientDuration
        );
      }
      if (reqSeq !== analysisSeqRef.current) return;

      const resolvedVideoId =
        existingLibVideo?.id ||
        effectiveReceipt?.uploadId ||
        (validYoutubeId && !effectiveReceipt ? `yt_${validYoutubeId}` : sanitizeId('vid'));

      // Leave title blank when YouTube URL was pasted without resolved metadata so server fetches real title
      const requestTitle =
        title.trim() ||
        effectiveReceipt?.fileName ||
        existingLibVideo?.title ||
        (validYoutubeId && !effectiveReceipt ? '' : 'Untitled Draft Video');

      const duration =
        effectiveReceipt?.durationSeconds ||
        clientDuration ||
        existingLibVideo?.durationSeconds ||
        0;
      const format: VideoFormat =
        effectiveReceipt?.format ||
        existingLibVideo?.format ||
        (duration > 0 && duration <= 60 ? 'shorts' : 'long');

      const resp = await youtubeFetch('/api/video/analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          uploadId: effectiveReceipt?.uploadId,
          videoId: resolvedVideoId,
          ...(validYoutubeId && !effectiveReceipt ? { youtubeVideoId: validYoutubeId } : {}),
          title: requestTitle,
          description,
          durationSeconds: duration,
          format,
          language,
          targetRegion,
          transcriptSnippet,
          sampledFrames,
          userApprovedExternalProcessing: approvedExternal,
        }),
      });

      const rawText = await resp.text();
      if (reqSeq !== analysisSeqRef.current) return;

      let job: {
        jobId?: string;
        status?: AnalysisStatus;
        processingMode?: VideoAnalysis['processingMode'];
        modelUsed?: string;
        error?: string;
        blockedReason?: string;
        resolvedMetadata?: {
          title?: string;
          description?: string;
          durationSeconds?: number;
          format?: VideoFormat;
        };
        result?: import('../types/domain.ts').StructuredVideoAnalysisPayload;
      };
      try {
        job = JSON.parse(rawText);
      } catch {
        setJobStatus('FAILED');
        setError(`Server returned non-JSON response (HTTP ${resp.status}). Please retry.`);
        return;
      } finally {
        // Server deletes temp staged upload after runModularVideoAnalysis completes
        if (effectiveReceipt) {
          setUploadReceipt(null);
        }
      }

      if (reqSeq !== analysisSeqRef.current) return;
      setJobStatus(job.status ?? 'FAILED');

      if (job.status === 'BLOCKED') {
        setError(job.blockedReason || 'Analysis blocked.');
        return;
      }

      if (!resp.ok || job.status !== 'ANALYZED' || !job.result) {
        setError(job.error || 'AI analysis failed.');
        return;
      }

      const finalDuration =
        job.resolvedMetadata?.durationSeconds && job.resolvedMetadata.durationSeconds > 0
          ? job.resolvedMetadata.durationSeconds
          : job.result.video_metadata?.duration_seconds > 0
            ? job.result.video_metadata.duration_seconds
            : duration;
      const finalFormat: VideoFormat =
        job.resolvedMetadata?.format ||
        job.result.video_metadata?.format ||
        (finalDuration > 0 && finalDuration <= 60 ? 'shorts' : format);
      const effectiveTitle =
        requestTitle ||
        job.resolvedMetadata?.title ||
        job.result.video_metadata?.title ||
        (validYoutubeId ? `YouTube Video (${validYoutubeId})` : 'Uploaded Video');
      const effectiveDescription =
        description ||
        job.resolvedMetadata?.description ||
        existingLibVideo?.description ||
        '';

      // Reflect server-resolved metadata cleanly in the form inputs
      if (!title.trim() && effectiveTitle) setTitle(effectiveTitle);
      if (!description && effectiveDescription) setDescription(effectiveDescription);
      if (finalDuration > 0 && clientDuration <= 0) setClientDuration(finalDuration);

      const ownerId = getActiveOwnerId();
      const now = new Date().toISOString();
      const existingVersions = analyses.filter((a) => a.videoId === resolvedVideoId).length;
      const overallScore = computeEvidenceBasedOverallScore(job.result);

      // Preserve immutable source/youtubeVideoId/createdAt when updating an existing Firestore video doc
      if (existingLibVideo) {
        await saveRecord('videos', {
          ...existingLibVideo,
          ownerId: existingLibVideo.ownerId || ownerId,
          title: effectiveTitle.slice(0, 200),
          description: effectiveDescription.slice(0, 5000),
          durationSeconds: finalDuration,
          format: finalFormat,
          language,
          ...(effectiveReceipt?.fileName ? { fileName: effectiveReceipt.fileName } : {}),
          ...(effectiveReceipt?.sizeBytes ? { fileSizeBytes: effectiveReceipt.sizeBytes } : {}),
          ...(effectiveReceipt?.mimeType ? { mimeType: effectiveReceipt.mimeType } : {}),
          ...(effectiveReceipt?.sha256 ? { sha256: effectiveReceipt.sha256 } : {}),
          uploadStatus: 'ANALYZED',
          updatedAt: now,
        });
      } else if (validYoutubeId && !effectiveReceipt) {
        await saveRecord('videos', {
          id: resolvedVideoId,
          ownerId,
          source: 'youtube',
          youtubeVideoId: validYoutubeId,
          title: effectiveTitle.slice(0, 200),
          description: effectiveDescription.slice(0, 5000),
          durationSeconds: finalDuration,
          format: finalFormat,
          language,
          uploadStatus: 'ANALYZED',
          createdAt: now,
          updatedAt: now,
        });
      } else {
        await saveRecord('videos', {
          id: resolvedVideoId,
          ownerId,
          source: 'upload',
          title: effectiveTitle.slice(0, 200),
          description: effectiveDescription.slice(0, 5000),
          durationSeconds: finalDuration,
          format: finalFormat,
          language,
          ...(effectiveReceipt?.fileName ? { fileName: effectiveReceipt.fileName } : {}),
          ...(effectiveReceipt?.sizeBytes ? { fileSizeBytes: effectiveReceipt.sizeBytes } : {}),
          ...(effectiveReceipt?.mimeType ? { mimeType: effectiveReceipt.mimeType } : {}),
          ...(effectiveReceipt?.sha256 ? { sha256: effectiveReceipt.sha256 } : {}),
          uploadStatus: 'ANALYZED',
          createdAt: now,
          updatedAt: now,
        });
      }

      const savedAnalysis = await saveRecord('video_analyses', {
        id: sanitizeId('ana'),
        ownerId,
        videoId: resolvedVideoId,
        version: existingVersions + 1,
        status: 'ANALYZED',
        modelUsed: (job.modelUsed || 'gemini-3.5-flash-lite').slice(0, 100),
        processingMode: job.processingMode || 'METADATA_ONLY',
        ...(typeof overallScore === 'number' ? { overallScore } : {}),
        confidence: job.result.confidence,
        summary: `Mode: ${job.processingMode || 'METADATA_ONLY'} · Severity: ${job.result.severity} · Hook ${job.result.hook_strength.score ?? 'N/A'}`.slice(0, 2000),
        videoMetadata: job.result.video_metadata,
        sceneAnalysis: job.result.scene_analysis,
        dialogueAnalysis: job.result.dialogue_analysis,
        audioAnalysis: job.result.audio_analysis,
        visualQuality: job.result.visual_quality,
        editingQuality: job.result.editing_quality,
        storytellingQuality: job.result.storytelling_quality,
        hookStrength: job.result.hook_strength,
        pacingAnalysis: job.result.pacing_analysis,
        subtitleAnalysis: job.result.subtitle_analysis,
        improvementSuggestions: job.result.improvement_suggestions.slice(0, 10).map((s) => ({
          id: (s.id || sanitizeId('sug')).slice(0, 128),
          title: (s.title || 'Improvement').slice(0, 200),
          category: s.category,
          severity: s.severity,
          timestamp: (s.timestamp || '00:00').slice(0, 64),
          evidence: (s.evidence || '').slice(0, 1000),
          actionableFix: (s.actionableFix || '').slice(0, 1000),
          epistemicType: s.epistemicType,
        })),
        evidence: job.result.evidence.slice(0, 10).map((e) => ({
          timestamp: (e.timestamp || '00:00').slice(0, 64),
          observation: (e.observation || '').slice(0, 1000),
          category: e.category,
          ...(e.severity ? { severity: e.severity } : {}),
        })),
        limitations: job.result.limitations.slice(0, 10).map((l) => l.slice(0, 950)),
        createdAt: now,
        updatedAt: now,
      });

      for (const sug of job.result.improvement_suggestions.slice(0, 5)) {
        await saveRecord('improvement_history', {
          id: sanitizeId('imp'),
          ownerId,
          videoId: resolvedVideoId,
          analysisId: savedAnalysis.id,
          version: savedAnalysis.version,
          actionTitle: (sug.title || 'Video improvement').slice(0, 200),
          category: (sug.category || 'GENERAL').slice(0, 64),
          status: 'OPEN',
          notes: `[${sug.timestamp || '00:00'}] ${sug.actionableFix || ''}`.slice(0, 1000),
          createdAt: now,
          updatedAt: now,
        });
      }

      const report = buildReportFromAnalysis({
        ownerId,
        videoTitle: effectiveTitle,
        analysis: savedAnalysis,
      });
      await saveRecord('reports', report);

      if (reqSeq === analysisSeqRef.current) {
        setActiveAnalysis(savedAnalysis);
      }
      await onRefreshDb();
    } catch (err) {
      if (reqSeq !== analysisSeqRef.current) return;
      setJobStatus('FAILED');
      setError(err instanceof Error ? err.message : 'Unexpected analysis error.');
    }
  };

  const canRun =
    jobStatus !== 'PROCESSING' &&
    !uploading &&
    !hasInvalidYoutubeInput &&
    Boolean(selectedFile || uploadReceipt || validYoutubeId || title.trim());

  const activeModeLabel = selectedFile || uploadReceipt
    ? 'Local File (Video + Audio)'
    : validYoutubeId
      ? 'YouTube URL Stream (Video + Audio)'
      : 'Metadata Only';

  return (
    <div className="space-y-6">
      {/* Upload & Source Selection Card */}
      <section className="rounded-xl border border-slate-800 bg-[#0E1526] p-5 lg:p-6 space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="font-display text-base font-semibold text-slate-100">
              Multimodal Gemini Video Analyzer
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Analyze synced public YouTube videos directly via fileUri or upload a local .mp4, .mov, or .webm file via the Gemini Files API (ACTIVE state) for complete scene, dialogue, audio, visual, and editing analysis.
            </p>
          </div>
          {jobStatus && <StatusIndicator status={jobStatus} />}
        </div>

        {/* Synced YouTube Video Selector & URL Bar */}
        <div className="rounded-xl border border-slate-800 bg-[#070B14] p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-xs font-semibold text-slate-200 flex items-center gap-1.5">
              <Youtube className="w-4 h-4 text-rose-400" aria-hidden="true" />
              <span>Analyze Synced YouTube Video or Paste URL</span>
            </div>
            <span className="text-[11px] font-mono-tabular text-blue-300">
              Input Mode: {activeModeLabel}
            </span>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs text-slate-400 mb-1">
                Synced Channel Video ({syncedYoutubeVideos.length})
              </label>
              <select
                value={selectedLibraryVideoId}
                onChange={(e) => {
                  const vid = videos.find((v) => v.id === e.target.value);
                  applyLibraryVideoSelection(vid);
                }}
                className="w-full min-h-[44px] px-3 rounded-lg bg-[#0E1526] border border-slate-800 text-sm text-slate-100 focus:outline-none focus:border-blue-500"
              >
                <option value="">-- Custom Upload / Paste YouTube URL --</option>
                {syncedYoutubeVideos.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.title} ({Math.round(v.durationSeconds)}s · {v.format})
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-xs text-slate-400 mb-1">
                YouTube Video URL or 11-Char Video ID
              </label>
              <div className="relative">
                <Link2
                  className="w-4 h-4 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2"
                  aria-hidden="true"
                />
                <input
                  type="text"
                  value={youtubeInput}
                  onChange={(e) => handleYoutubeInputChange(e.target.value)}
                  placeholder="https://www.youtube.com/watch?v=... or Shorts URL"
                  className="w-full min-h-[44px] pl-9 pr-3 rounded-lg bg-[#0E1526] border border-slate-800 text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-blue-500"
                />
              </div>
            </div>
          </div>

          {validYoutubeId && !(selectedFile || uploadReceipt) && (
            <div className="text-xs text-emerald-300 flex items-center gap-1.5 font-mono-tabular">
              <CheckCircle2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span>
                YouTube video {validYoutubeId}{' '}
                {loadingYoutubeMeta
                  ? '— loading video title & duration...'
                  : 'ready — Gemini will analyze actual video + audio stream directly.'}
              </span>
            </div>
          )}

          {hasInvalidYoutubeInput && (
            <div className="text-xs text-amber-300 flex items-center gap-1.5">
              <AlertTriangle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span>
                Unrecognized YouTube URL or ID. Use youtube.com/watch?v=..., youtube.com/shorts/..., youtu.be/..., or an 11-character ID.
              </span>
            </div>
          )}
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
          {/* Optional Local File Drop & Upload */}
          <div className="space-y-4">
            <input
              ref={fileInputRef}
              type="file"
              accept=".mp4,.mov,.webm,video/mp4,video/quicktime,video/webm"
              onChange={handleFilePicked}
              className="hidden"
            />
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="w-full min-h-[112px] rounded-xl border border-dashed border-slate-700 hover:border-blue-500/70 bg-[#070B14] p-4 flex flex-col items-center justify-center gap-2 text-center transition-colors"
            >
              <UploadCloud className="w-6 h-6 text-blue-400" aria-hidden="true" />
              <div className="text-sm font-medium text-slate-200">
                {selectedFile
                  ? selectedFile.name
                  : 'Optional: Select Local .MP4, .MOV, or .WEBM Video File'}
              </div>
              <div className="text-xs text-slate-400 font-mono-tabular">
                {selectedFile
                  ? `${(selectedFile.size / (1024 * 1024)).toFixed(2)} MB · Duration: ${clientDuration}s`
                  : 'Uploaded to Gemini Files API (waits for ACTIVE state, up to 500 MB)'}
              </div>
            </button>

            {uploading && (
              <div className="space-y-2">
                <div className="flex items-center justify-between text-xs text-slate-300 font-mono-tabular">
                  <span>Uploading to temporary staging...</span>
                  <span>{uploadProgress}%</span>
                </div>
                <div className="h-2 rounded-full bg-slate-800 overflow-hidden">
                  <div
                    className="h-full bg-blue-500 transition-all duration-150"
                    style={{ width: `${uploadProgress}%` }}
                  />
                </div>
              </div>
            )}

            <div className="flex flex-wrap gap-2.5">
              <button
                type="button"
                onClick={handleUploadFile}
                disabled={!selectedFile || uploading}
                className="min-h-[44px] px-4 py-2 rounded-lg border border-slate-700 bg-[#131C31] hover:border-blue-500/60 disabled:opacity-40 text-sm font-medium text-slate-100 inline-flex items-center gap-2"
              >
                <FileVideo className="w-4 h-4 text-blue-400" aria-hidden="true" />
                <span>{uploading ? 'Uploading...' : '1. Upload & Inspect File'}</span>
              </button>

              {(selectedFile || uploading || uploadReceipt) && (
                <button
                  type="button"
                  onClick={handleClearSelectedFile}
                  className="min-h-[44px] px-4 py-2 rounded-lg border border-rose-500/30 bg-rose-500/10 hover:bg-rose-500/20 text-rose-300 text-sm font-medium inline-flex items-center gap-2"
                >
                  {uploading ? <X className="w-4 h-4" /> : <Trash2 className="w-4 h-4" />}
                  <span>{uploading ? 'Cancel Upload' : 'Remove File'}</span>
                </button>
              )}
            </div>

            {uploadReceipt && (
              <div className="rounded-lg border border-emerald-500/25 bg-emerald-500/5 p-3.5 text-xs space-y-1 font-mono-tabular text-slate-300">
                <div className="text-emerald-400 font-medium flex items-center gap-1.5">
                  <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>Staged & Verified (UPLOADED — ready for Gemini analysis)</span>
                </div>
                <div>Duration: {uploadReceipt.durationSeconds}s · Format: {uploadReceipt.format}</div>
                <div className="truncate">SHA-256: {uploadReceipt.sha256}</div>
              </div>
            )}
          </div>

          {/* Analysis Context & Consent Gate */}
          <div className="space-y-3.5">
            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1">Video Title</label>
              <input
                type="text"
                value={title}
                onChange={(e) => {
                  userEditedMetaRef.current = true;
                  setTitle(e.target.value);
                }}
                placeholder="e.g., Motorola Moto G85 30-Day Review in Hinglish"
                className="w-full min-h-[44px] px-3 rounded-lg bg-[#070B14] border border-slate-800 text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-blue-500"
              />
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1">Language</label>
                <select
                  value={language}
                  onChange={(e) => setLanguage(e.target.value as SupportedLanguage)}
                  className="w-full min-h-[44px] px-3 rounded-lg bg-[#070B14] border border-slate-800 text-sm text-slate-100 focus:outline-none focus:border-blue-500"
                >
                  <option value="en">English</option>
                  <option value="hi">Hindi</option>
                  <option value="hinglish">Hinglish</option>
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1">Target Audience</label>
                <select
                  value={targetRegion}
                  onChange={(e) => setTargetRegion(e.target.value as TargetRegion)}
                  className="w-full min-h-[44px] px-3 rounded-lg bg-[#070B14] border border-slate-800 text-sm text-slate-100 focus:outline-none focus:border-blue-500"
                >
                  <option value="IN">India</option>
                  <option value="US">USA</option>
                  <option value="BOTH">India + USA</option>
                </select>
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1">
                Optional Dialogue / Script Notes
              </label>
              <textarea
                rows={2}
                value={transcriptSnippet}
                onChange={(e) => setTranscriptSnippet(e.target.value)}
                placeholder="Optional script or subtitle notes to cross-check against video audio..."
                className="w-full p-3 rounded-lg bg-[#070B14] border border-slate-800 text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-blue-500"
              />
            </div>

            <label className="flex items-start gap-2.5 p-3 rounded-lg border border-slate-800 bg-[#070B14] cursor-pointer">
              <input
                type="checkbox"
                checked={approvedExternal}
                onChange={(e) => setApprovedExternal(e.target.checked)}
                className="mt-0.5 w-4 h-4 accent-blue-600"
              />
              <span className="text-xs text-slate-300 leading-relaxed">
                I approve transmitting this video file or YouTube URL to the server-side{' '}
                <strong className="text-slate-100">Google Gemini API</strong> for multimodal video + audio analysis. Temporary uploaded files are deleted immediately after processing.
              </span>
            </label>

            <button
              type="button"
              onClick={handleRunAnalysis}
              disabled={!canRun}
              className="w-full min-h-[46px] px-5 py-2.5 rounded-lg bg-blue-600 hover:bg-blue-500 disabled:opacity-45 text-white text-sm font-medium inline-flex items-center justify-center gap-2 transition-colors"
            >
              <Play className="w-4 h-4" aria-hidden="true" />
              <span>
                {uploading
                  ? `Uploading Video (${uploadProgress}%)...`
                  : jobStatus === 'PROCESSING'
                    ? 'Analyzing Video & Audio with Gemini...'
                    : '2. Run AI Video Analysis'}
              </span>
            </button>
          </div>
        </div>

        {error && (
          <div
            role="alert"
            className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-3.5 text-sm text-amber-200 flex items-start gap-2.5"
          >
            <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" aria-hidden="true" />
            <span>{error}</span>
          </div>
        )}
      </section>

      {/* Active Analysis Result */}
      {activeAnalysis && (() => {
        const reportTitle =
          videos.find((v) => v.id === activeAnalysis.videoId)?.title ||
          activeAnalysis.videoMetadata?.title ||
          activeAnalysis.videoId;

        const categoryCards = (
          [
            ['Hook Strength', 'HOOK', activeAnalysis.hookStrength],
            ['Pacing Analysis', 'PACING', activeAnalysis.pacingAnalysis],
            ['Storytelling Quality', 'STORYTELLING', activeAnalysis.storytellingQuality],
            ['Scene Analysis', 'VISUAL', activeAnalysis.sceneAnalysis],
            ['Dialogue Analysis', 'DIALOGUE', activeAnalysis.dialogueAnalysis],
            ['Audio Analysis', 'AUDIO', activeAnalysis.audioAnalysis],
            ['Visual Quality', 'VISUAL', activeAnalysis.visualQuality],
            ['Editing Quality', 'EDITING', activeAnalysis.editingQuality],
            ['Subtitle Analysis', 'SUBTITLES', activeAnalysis.subtitleAnalysis],
          ] as const
        ).map(([label, fallbackCategory, sec]) => {
          const obsList = sec?.timestamped_observations?.length
            ? sec.timestamped_observations
            : sec?.findings || [];
          const reach100Tips =
            sec?.toReach100 && sec.toReach100.length > 0
              ? sec.toReach100
              : sec?.actionable_feedback && sec.actionable_feedback.length > 0
                ? sec.actionable_feedback
                : (activeAnalysis.improvementSuggestions || [])
                    .filter((s) => s.category === fallbackCategory)
                    .map((s) => `[${s.timestamp}] ${s.actionableFix}`)
                    .slice(0, 3);
          const needsReach100 = Boolean(sec && sec.score !== null && sec.score < 100);
          const effectiveTips =
            reach100Tips.length > 0
              ? reach100Tips
              : needsReach100
                ? ['Re-run AI Video Analysis to generate specific timestamped 100/100 fixes for this category.']
                : [];
          return { label, sec, obsList, needsReach100, effectiveTips };
        });

        const allFixBlocks = categoryCards
          .filter((c) => c.needsReach100 && c.effectiveTips.length > 0)
          .map(
            (c) =>
              `${c.label} (${c.sec?.score ?? 'N/A'}/100 -> 100/100):\n` +
              c.effectiveTips.map((tip, idx) => `  ${idx + 1}. ${tip}`).join('\n')
          );

        const fullChecklistText = [
          `${reportTitle} — How to Reach 100/100 Checklist (Overall: ${
            typeof activeAnalysis.overallScore === 'number'
              ? `${activeAnalysis.overallScore}/100`
              : 'N/A'
          })`,
          '',
          ...allFixBlocks,
        ].join('\n');

        return (
          <section className="rounded-xl border border-slate-800 bg-[#0E1526] p-5 lg:p-6 space-y-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="font-display text-lg font-bold text-slate-100">
                  Analysis v{activeAnalysis.version} — {reportTitle}
                </h3>
                <div className="text-xs text-slate-400 mt-1 font-mono-tabular">
                  Mode: {activeAnalysis.processingMode} · Model: {activeAnalysis.modelUsed} · Confidence:{' '}
                  {activeAnalysis.confidence}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-3">
                {allFixBlocks.length > 0 && (
                  <button
                    type="button"
                    onClick={() => handleCopyText('__ALL__', fullChecklistText)}
                    className="min-h-[40px] px-3.5 py-2 rounded-lg border border-purple-500/40 bg-purple-600/15 hover:bg-purple-600/25 text-purple-200 text-xs font-medium inline-flex items-center gap-1.5 transition-colors"
                  >
                    {copiedKey === '__ALL__' ? (
                      <>
                        <Check className="w-3.5 h-3.5 text-emerald-400" aria-hidden="true" />
                        <span>Copied All Fixes!</span>
                      </>
                    ) : (
                      <>
                        <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>Copy All 100/100 Fixes</span>
                      </>
                    )}
                  </button>
                )}

                <div className="text-right">
                  <div className="text-xs text-slate-400">Overall Score</div>
                  <div className="font-mono-tabular text-xl font-bold text-slate-100">
                    {typeof activeAnalysis.overallScore === 'number'
                      ? `${activeAnalysis.overallScore}/100`
                      : 'Unavailable'}
                  </div>
                </div>
                <StatusIndicator status={activeAnalysis.status} />
              </div>
            </div>

            {activeAnalysis.processingMode === 'METADATA_ONLY' && (validYoutubeId || selectedFile || uploadReceipt) && (
              <div className="rounded-lg border border-blue-500/30 bg-blue-500/10 p-3.5 text-xs text-blue-200 flex flex-wrap items-center justify-between gap-2">
                <span>
                  Showing an earlier metadata-only run. Click <strong>2. Run AI Video Analysis</strong> above to score Scene, Dialogue, Audio, Visual, and Editing from the actual video.
                </span>
              </div>
            )}

            {activeAnalysis.limitations.length > 0 && (
              <div className="rounded-lg border border-amber-500/25 bg-amber-500/5 p-3.5 text-xs text-amber-200 space-y-1">
                <div className="font-semibold text-amber-300 flex items-center gap-1.5">
                  <ShieldCheck className="w-4 h-4" aria-hidden="true" />
                  <span>Data Scope & Limitations</span>
                </div>
                {activeAnalysis.limitations.map((lim, i) => (
                  <div key={i}>• {lim}</div>
                ))}
              </div>
            )}

            {/* 9 Analysis Sections */}
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3.5">
              {categoryCards.map(({ label, sec, obsList, needsReach100, effectiveTips }) => {
                const sectionCopyPayload = `${label} (${sec?.score ?? 'N/A'}/100 -> How to Reach 100/100):\n${effectiveTips
                  .map((t, idx) => `${idx + 1}. ${t}`)
                  .join('\n')}`;

                return (
                  <div
                    key={label}
                    className="rounded-lg border border-slate-800 bg-[#070B14] p-4 space-y-2.5 flex flex-col"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-slate-200">{label}</span>
                      <span className="font-mono-tabular text-sm font-bold text-blue-400">
                        {sec && sec.score !== null ? `${sec.score}/100` : 'N/A'}
                      </span>
                    </div>
                    {sec && <EpistemicLabel type={sec.epistemicType} />}
                    <p className="text-xs text-slate-300 leading-relaxed">
                      {sec?.summary || 'No observation recorded.'}
                    </p>
                    {obsList.length > 0 && (
                      <ul className="text-[11px] text-slate-400 space-y-1 border-t border-slate-800/70 pt-2">
                        {obsList.slice(0, 3).map((obs, idx) => (
                          <li key={idx}>• {obs}</li>
                        ))}
                      </ul>
                    )}

                    {needsReach100 && (
                      <div className="rounded-lg border border-purple-500/30 bg-purple-500/10 p-3 space-y-2 mt-auto">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[11px] font-semibold text-purple-200 inline-flex items-center gap-1">
                            <Sparkles className="w-3.5 h-3.5 text-purple-400" aria-hidden="true" />
                            <span>How to Reach 100/100</span>
                          </span>
                          <button
                            type="button"
                            onClick={() => handleCopyText(label, sectionCopyPayload)}
                            aria-label={`Copy ${label} 100/100 fixes`}
                            className="min-h-[28px] px-2 py-1 rounded border border-purple-400/30 bg-[#0E1526] hover:border-purple-400/70 text-[11px] font-medium text-purple-200 inline-flex items-center gap-1 transition-colors"
                          >
                            {copiedKey === label ? (
                              <>
                                <Check className="w-3 h-3 text-emerald-400" aria-hidden="true" />
                                <span className="text-emerald-300">Copied!</span>
                              </>
                            ) : (
                              <>
                                <Copy className="w-3 h-3" aria-hidden="true" />
                                <span>Copy</span>
                              </>
                            )}
                          </button>
                        </div>
                        <ul className="text-[11px] text-slate-200 space-y-1.5 leading-relaxed">
                          {effectiveTips.slice(0, 3).map((tip, idx) => (
                            <li key={idx}>
                              {idx + 1}. {tip}
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

          {/* Timestamped Evidence Timeline */}
          {(activeAnalysis.evidence?.length ?? 0) > 0 && (
            <div className="space-y-2">
              <h4 className="text-sm font-semibold text-slate-100">Observed Video & Audio Timeline</h4>
              <div className="divide-y divide-slate-800/80 rounded-lg border border-slate-800 bg-[#070B14]">
                {activeAnalysis.evidence!.map((ev, idx) => (
                  <div key={idx} className="p-3 flex flex-wrap items-start justify-between gap-2 text-xs">
                    <div className="flex items-start gap-2.5 min-w-0 flex-1">
                      <span className="font-mono-tabular text-blue-300 shrink-0">{ev.timestamp}</span>
                      <span className="text-slate-300">{ev.observation}</span>
                    </div>
                    <EpistemicLabel type={ev.category} />
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Priority Suggestions */}
          {(activeAnalysis.improvementSuggestions?.length ?? 0) > 0 && (
            <div className="space-y-2.5">
              <h4 className="text-sm font-semibold text-slate-100">Timestamped Improvement Suggestions</h4>
              <div className="divide-y divide-slate-800/80 rounded-lg border border-slate-800 bg-[#070B14]">
                {activeAnalysis.improvementSuggestions!.map((sug) => (
                  <div key={sug.id} className="p-3.5 space-y-1">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-sm font-medium text-slate-100">{sug.title}</span>
                      <span className="text-xs font-mono-tabular text-slate-400">
                        {sug.severity} · {sug.category} · {sug.timestamp}
                      </span>
                    </div>
                    <p className="text-xs text-slate-400">Evidence: {sug.evidence}</p>
                    <p className="text-xs text-blue-300">Fix: {sug.actionableFix}</p>
                  </div>
                ))}
              </div>
            </div>
          )}
        </section>
        );
      })()}
    </div>
  );
}
