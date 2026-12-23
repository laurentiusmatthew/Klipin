import { useState, useEffect, useRef, useCallback } from 'react';
import { requestWakeLock, releaseWakeLock } from '../utils/deviceUtils';
import { hasStoredCookies, getStoredCookies } from '../utils/cookieUtils';
import type { RenderSettings, BatchRenderProgress, SourcePrepProgress, AnalyzeResponse } from '../types';

export interface UseBatchRenderProps {
  result: AnalyzeResponse | null;
  url: string;
  sourceMode: 'youtube' | 'twitch' | 'gdrive' | 'upload';
  uploadedVideoFile: File | null;
  loading: boolean;
  isCurrentVideoYouTube: () => boolean;
  setCookieWarningState: React.Dispatch<React.SetStateAction<{
    isOpen: boolean;
    actionType: 'render' | 'download';
    onProceed: () => void;
  }>>;
}

export function useBatchRender({
  result,
  url,
  loading,
  isCurrentVideoYouTube,
  setCookieWarningState,
}: UseBatchRenderProps) {
  const [batchProgress, setBatchProgress] = useState<BatchRenderProgress | null>(null);
  const [sourcePrepProgress, setSourcePrepProgress] = useState<SourcePrepProgress | null>(null);
  const [isLaunchingRender, setIsLaunchingRender] = useState(false);
  const [isCancellingRender, setIsCancellingRender] = useState(false);
  const batchEventSourceRef = useRef<EventSource | null>(null);
  const activeBatchIdRef = useRef<string | null>(null);

  const listenToBatchProgress = useCallback((batchId: string) => {
    if (batchEventSourceRef.current) {
      batchEventSourceRef.current.close();
      batchEventSourceRef.current = null;
    }
    const eventSource = new EventSource(`/api/render-progress/${batchId}`);
    batchEventSourceRef.current = eventSource;

    eventSource.onmessage = (event) => {
      try {
        const progressData: BatchRenderProgress = JSON.parse(event.data);
        setBatchProgress(progressData);
        if (
          progressData.overall_status === 'completed' ||
          progressData.overall_status === 'error' ||
          progressData.overall_status === 'cancelled'
        ) {
          eventSource.close();
          if (batchEventSourceRef.current === eventSource) {
            batchEventSourceRef.current = null;
          }
        }
      } catch (err) {
        console.error('Failed to parse progress SSE:', err);
      }
    };

    eventSource.onerror = (err) => {
      console.error('SSE connection error:', err);
      eventSource.close();
      if (batchEventSourceRef.current === eventSource) {
        batchEventSourceRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (batchProgress?.overall_status === 'running') {
      activeBatchIdRef.current = batchProgress.batch_id;
      requestWakeLock();
    } else {
      activeBatchIdRef.current = null;
      if (!loading) {
        releaseWakeLock();
      }
    }
  }, [batchProgress?.overall_status, batchProgress?.batch_id, loading]);

  useEffect(() => {
    if (loading) {
      requestWakeLock();
    } else if (batchProgress?.overall_status !== 'running') {
      releaseWakeLock();
    }
  }, [loading, batchProgress?.overall_status]);

  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        const runningBatchId = activeBatchIdRef.current;
        if (runningBatchId) {
          listenToBatchProgress(runningBatchId);
        }
        if (loading || activeBatchIdRef.current) {
          requestWakeLock();
        }
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      if (batchEventSourceRef.current) {
        batchEventSourceRef.current.close();
        batchEventSourceRef.current = null;
      }
      releaseWakeLock();
    };
  }, [listenToBatchProgress, loading]);

  const handleStartBatchRender = async (settings: RenderSettings, forceProceed = false) => {
    if (!result) return;

    if (!forceProceed && isCurrentVideoYouTube() && !hasStoredCookies()) {
      const skipped = sessionStorage.getItem('cheatclip_skip_cookie_warning') === 'true';
      if (!skipped) {
        setCookieWarningState({
          isOpen: true,
          actionType: 'render',
          onProceed: () => {
            setCookieWarningState(prev => ({ ...prev, isOpen: false }));
            handleStartBatchRender(settings, true);
          },
        });
        return;
      }
    }

    setIsLaunchingRender(true);
    setSourcePrepProgress(null);

    // Pastikan tidak ada parameter client_gpu / browser_wasm yang bocor ke request
    const safeHwAccel =
      settings.hardwareAccel === 'client_gpu' || settings.hardwareAccel === 'browser_wasm'
        ? 'nvenc'
        : settings.hardwareAccel || 'nvenc';

    try {
      const userCookies = getStoredCookies();
      const resp = await fetch('/api/render-batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          video_url:
            result.video_url && !result.video_url.startsWith('blob:')
              ? result.video_url
              : result.video_id?.startsWith('upload_') || result.video_id?.startsWith('gdrive_')
                ? `/api/video/${result.video_id}`
                : url || `https://www.youtube.com/watch?v=${result.video_id}`,
          video_id: result.video_id,
          clips: settings.selectedClips,
          cookies: userCookies || undefined,
          settings: {
            aspect_ratio: settings.aspectRatio,
            background_style: settings.backgroundStyle,
            enable_face_tracking: settings.enableFaceTracking,
            deep_insight_mode: settings.deepInsightMode || 'auto',
            streamer_preset: settings.streamerPreset,
            facecam_position: settings.facecamPosition || 'auto',
            title_text: settings.titleText,
            title_prefix: settings.titlePrefix || '',
            title_suffix: settings.titleSuffix || '',
            file_name_prefix: settings.fileNamePrefix || '',
            file_name_suffix: settings.fileNameSuffix || '',
            title_position: settings.titlePosition,
            title_duration: settings.titleDuration || 'entire',
            subtitles_enabled: settings.subtitlesEnabled !== false && settings.captionStyle !== 'none',
            caption_style: settings.subtitlesEnabled === false ? 'none' : settings.captionStyle,
            caption_font: settings.captionFont,
            title_font: settings.titleFont || settings.captionFont || 'Outfit',
            font_size: settings.fontSize,
            title_font_size: settings.titleFontSize || settings.fontSize || 'medium',
            font_size_px: settings.fontSizePx,
            title_font_size_px: settings.titleFontSizePx,
            text_case: settings.textCase,
            title_text_case: settings.titleTextCase || settings.textCase,
            title_y_percent: settings.titleYPercent,
            title_x_percent: settings.titleXPercent !== undefined ? settings.titleXPercent : 50.0,
            crop_x_percent: settings.cropXPercent !== undefined ? settings.cropXPercent : null,
            subtitle_y_percent: settings.subtitleYPercent,
            subtitle_offset_seconds: settings.subtitleOffsetSeconds !== undefined ? settings.subtitleOffsetSeconds : 0.0,
            subtitle_position_mode: settings.subtitlePositionMode || 'bottom',
            subtitle_center_y_percent: settings.subtitleCenterYPercent !== undefined ? settings.subtitleCenterYPercent : 50.0,
            bgm_enabled: settings.bgmEnabled || false,
            bgm_file_path: settings.bgmFilePath || null,
            bgm_volume: settings.bgmVolume !== undefined ? settings.bgmVolume : 25.0,
            bgm_start_offset: settings.bgmStartOffset || 0.0,
            hook_sfx_enabled: settings.hookSfxEnabled || false,
            hook_sfx_file_path: settings.hookSfxFilePath || null,
            hook_sfx_volume: settings.hookSfxVolume !== undefined ? settings.hookSfxVolume : 100.0,
            original_audio_volume: settings.originalAudioVolume !== undefined ? settings.originalAudioVolume : 100.0,
            watermark_enabled: settings.watermarkEnabled || false,
            watermark_type: settings.watermarkType || 'image',
            watermark_file_path: settings.watermarkFilePath || null,
            watermark_text: settings.watermarkText || null,
            watermark_size: settings.watermarkSize !== undefined ? settings.watermarkSize : 20.0,
            watermark_opacity: settings.watermarkOpacity !== undefined ? settings.watermarkOpacity : 80.0,
            watermark_x: settings.watermarkX !== undefined ? settings.watermarkX : 90.0,
            watermark_y: settings.watermarkY !== undefined ? settings.watermarkY : 8.0,
            hardware_accel: safeHwAccel,
            render_mode: settings.renderMode || 'separate',
            compilation_title: settings.compilationTitle || null,
          },
          transcript: result.transcript,
        }),
      });

      if (!resp.ok) {
        const errJson = await resp.json().catch(() => ({}));
        throw new Error(errJson.detail || 'Failed to start batch render job');
      }

      const data = await resp.json();
      const batchId = data.batch_id;

      const isMerged = settings.renderMode === 'merged';
      setBatchProgress({
        batch_id: batchId,
        total_clips: isMerged ? 1 : settings.selectedClips.length,
        current_clip_index: 0,
        overall_status: 'running',
        clips: isMerged
          ? [
              {
                clip_index: 0,
                title:
                  settings.compilationTitle ||
                  (settings.selectedClips[0]?.title_suggestion ||
                    settings.selectedClips[0]?.title ||
                    'Highlight Compilation') + ` (${settings.selectedClips.length} Segments)`,
                status: 'pending',
                progress_percent: 0,
              },
            ]
          : settings.selectedClips.map((c, i) => {
              const base = (c.title_suggestion || c.title || `Clip #${i + 1}`).trim();
              const pfx = settings.titlePrefix || '';
              const sfx = settings.titleSuffix || '';
              const fullTitle = pfx || sfx ? `${pfx}${base}${sfx}`.trim() : base;
              return {
                clip_index: i,
                title: fullTitle,
                status: 'pending',
                progress_percent: 0,
              };
            }),
      });

      listenToBatchProgress(batchId);
    } catch (err: any) {
      alert(err.message || 'Error launching batch render');
    } finally {
      setIsLaunchingRender(false);
    }
  };

  const handleCancelRender = useCallback(async () => {
    setSourcePrepProgress(null);
    setIsLaunchingRender(false);
    if (!batchProgress?.batch_id) {
      return;
    }
    const batchId = batchProgress.batch_id;
    setIsCancellingRender(true);

    try {
      setBatchProgress(prev => (prev ? { ...prev, overall_status: 'cancelling' } : prev));

      await fetch(`/api/render-batch/${batchId}/cancel`, {
        method: 'POST',
      });

      if (batchEventSourceRef.current) {
        batchEventSourceRef.current.close();
        batchEventSourceRef.current = null;
      }

      setBatchProgress(prev => {
        if (!prev) return prev;
        return {
          ...prev,
          overall_status: 'cancelled',
          error_message: 'Render process was cancelled by the user.',
          clips: prev.clips.map(c =>
            c.status === 'downloading' ||
            c.status === 'transcribing' ||
            c.status === 'rendering' ||
            c.status === 'pending'
              ? { ...c, status: 'cancelled', error_message: 'Cancelled by user' }
              : c
          ),
        };
      });
    } catch (err) {
      console.error('Failed to cancel render batch:', err);
    } finally {
      setIsCancellingRender(false);
    }
  }, [batchProgress?.batch_id]);

  const handleRetryBatchClip = async (clipIndex?: number) => {
    if (!batchProgress?.batch_id) return;
    const batchId = batchProgress.batch_id;

    try {
      setBatchProgress(prev => {
        if (!prev) return prev;
        return {
          ...prev,
          overall_status: 'running',
          clips: prev.clips.map(c => {
            if (clipIndex === undefined || c.clip_index === clipIndex) {
              if (c.status === 'error' || c.status === 'cancelled' || c.status === 'pending') {
                return { ...c, status: 'pending', progress_percent: 0, error: undefined };
              }
            }
            return c;
          }),
        };
      });

      const userCookies = getStoredCookies();
      const resp = await fetch(`/api/render-batch/${batchId}/retry`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          clip_indices: clipIndex !== undefined ? [clipIndex] : undefined,
          cookies: userCookies || undefined,
        }),
      });

      if (!resp.ok) {
        const errJson = await resp.json().catch(() => ({}));
        throw new Error(errJson.detail || 'Failed to retry rendering');
      }

      listenToBatchProgress(batchId);
    } catch (err: any) {
      alert(err.message || 'Error retrying clip rendering');
    }
  };

  return {
    batchProgress,
    setBatchProgress,
    sourcePrepProgress,
    setSourcePrepProgress,
    isLaunchingRender,
    isCancellingRender,
    batchEventSourceRef,
    handleStartBatchRender,
    handleRetryBatchClip,
    handleCancelRender,
  };
}