// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Layout, NAV_ITEMS } from '../src/components/Layout.tsx';
import App from '../src/App.tsx';
import { VideoAnalyzerPage } from '../src/pages/VideoAnalyzerPage.tsx';
import type { UserSettings, Video, VideoAnalysis } from '../src/types/domain.ts';

// Mock Recharts ResponsiveContainer so it renders cleanly in happy-dom
vi.mock('recharts', async () => {
  const actual = await vi.importActual<typeof import('recharts')>('recharts');
  return {
    ...actual,
    ResponsiveContainer: ({ children }: { children: React.ReactNode }) => (
      <div style={{ width: 600, height: 300 }}>{children}</div>
    ),
  };
});

describe('Frontend Navigation, Responsive Mobile Drawer & Database Persistence', () => {
  let container: HTMLDivElement | null = null;

  afterEach(() => {
    if (container) {
      container.remove();
      container = null;
    }
    vi.restoreAllMocks();
  });

  it('renders all 13 required navigation pages and switches views cleanly', async () => {
    expect(NAV_ITEMS).toHaveLength(13);

    // Provide minimal fetch mock for /api/health and /api/youtube/status
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/health')) {
        return new Response(
          JSON.stringify({
            status: 'degraded',
            timestamp: new Date().toISOString(),
            server: { uptimeSeconds: 10, nodeVersion: 'v22.24.0' },
            integrations: {
              gemini: { configured: false, status: 'BLOCKED', model: 'gemini-4-hydrogen', missingVars: ['GEMINI_API_KEY'] },
              youtubeOAuth: { configured: false, status: 'BLOCKED', missingVars: ['YOUTUBE_CLIENT_ID', 'YOUTUBE_CLIENT_SECRET'], redirectUri: 'http://localhost:3000/api/youtube/callback' },
              firebase: { configured: true, status: 'READY', projectId: 'test' },
            },
          }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({
          configured: false,
          connected: false,
          status: 'BLOCKED',
          scopes: [],
          connectedAt: null,
          expiresAt: null,
          missingVars: ['YOUTUBE_CLIENT_ID', 'YOUTUBE_CLIENT_SECRET'],
        }),
        { status: 200 }
      );
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(<App />);
    });

    expect(container.textContent).toContain('NOVA YOUTUBE AI');
    expect(container.textContent).toContain('Dashboard');

    // Click through all 13 sidebar buttons and confirm page title updates
    for (const item of NAV_ITEMS) {
      const buttons = Array.from(container.querySelectorAll('aside nav button'));
      const targetBtn = buttons.find((b) => b.textContent?.includes(item.label)) as HTMLButtonElement | undefined;
      expect(targetBtn).toBeDefined();
      await act(async () => {
        targetBtn!.click();
      });
      const headerTitle = container.querySelector('header h1')?.textContent;
      expect(headerTitle).toBe(item.label);
    }

    await act(async () => {
      root.unmount();
    });
  });

  it('provides Android-first mobile drawer and >=44px touch targets for Moto G85', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const onNavigate = vi.fn();

    await act(async () => {
      root.render(
        <Layout
          activePage="dashboard"
          onNavigate={onNavigate}
          storageMode="indexeddb"
          youtubeConnected={false}
        >
          <div>Mobile Content</div>
        </Layout>
      );
    });

    // Mobile hamburger button has >=44px touch hitbox class
    const menuBtn = container.querySelector('button[aria-label="Open navigation menu"]') as HTMLButtonElement;
    expect(menuBtn).not.toBeNull();
    expect(menuBtn.className).toContain('min-w-[44px]');
    expect(menuBtn.className).toContain('min-h-[44px]');

    // Mobile bottom thumb-zone bar has 4 navigation tabs
    const mobileBottomBar = container.querySelector('nav[aria-label="Mobile Quick Navigation"]');
    expect(mobileBottomBar).not.toBeNull();
    expect(mobileBottomBar!.querySelectorAll('button')).toHaveLength(4);

    // Opening mobile drawer exposes all 13 navigation items
    await act(async () => {
      menuBtn.click();
    });
    const drawerNav = container.querySelector('nav[aria-label="Mobile Drawer Navigation"]');
    expect(drawerNav).not.toBeNull();
    expect(drawerNav!.querySelectorAll('button')).toHaveLength(13);

    await act(async () => {
      root.unmount();
    });
  });

  it('renders How to Reach 100/100 solution boxes for categories under 100 and supports Copy & Copy All', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    const now = new Date().toISOString();
    const makeSec = (score: number, tip: string) => ({
      score,
      summary: `Summary at ${score}/100.`,
      findings: [`00:01 - Observation for ${score}`],
      toReach100: score < 100 ? [tip, `00:05 - Second fix for ${score}`] : [],
      epistemicType: 'AI_QUALITATIVE_JUDGMENT' as const,
    });

    const settings: UserSettings = {
      id: 'user_settings',
      ownerId: 'u1',
      preferredLanguage: 'hinglish',
      targetAudience: 'BOTH',
      defaultFormat: 'shorts',
      allowExternalVideoProcessing: true,
      createdAt: now,
      updatedAt: now,
    };

    const videos: Video[] = [
      {
        id: 'yt_Kasgea8tgnA',
        ownerId: 'u1',
        source: 'youtube',
        youtubeVideoId: 'Kasgea8tgnA',
        title: 'Moto G85 Camera Test',
        durationSeconds: 58,
        format: 'shorts',
        language: 'hinglish',
        uploadStatus: 'ANALYZED',
        createdAt: now,
        updatedAt: now,
      },
    ];

    const analyses: VideoAnalysis[] = [
      {
        id: 'ana_100_test',
        ownerId: 'u1',
        videoId: 'yt_Kasgea8tgnA',
        version: 1,
        status: 'ANALYZED',
        modelUsed: 'gemini-3.5-flash-lite',
        processingMode: 'FULL_VIDEO_GEMINI',
        overallScore: 84,
        confidence: 'HIGH',
        summary: 'Strong overall delivery.',
        hookStrength: makeSec(82, '00:00-00:02: Open with final night photo result first.'),
        pacingAnalysis: makeSec(88, '00:10-00:14: Trim silent breath before comparison.'),
        storytellingQuality: makeSec(85, '00:25-00:32: Add clear verdict transition.'),
        sceneAnalysis: makeSec(80, '00:04-00:09: Stabilize handheld pan shot.'),
        dialogueAnalysis: makeSec(86, '00:15-00:20: Tighten Hinglish intro phrase.'),
        audioAnalysis: makeSec(79, '00:00-00:58: Boost voice clarity by +3dB around 3kHz.'),
        visualQuality: makeSec(100, ''),
        editingQuality: makeSec(84, '00:22-00:24: Add L-cut transition on phone flip.'),
        subtitleAnalysis: makeSec(75, '00:00-00:10: Enlarge bold center-lower captions.'),
        improvementSuggestions: [],
        evidence: [],
        limitations: [],
        createdAt: now,
        updatedAt: now,
      },
    ];

    container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <VideoAnalyzerPage
          settings={settings}
          analyses={analyses}
          videos={videos}
          onRefreshDb={async () => {}}
        />
      );
    });

    // 8 categories are < 100, Visual Quality is 100 so only 8 solution boxes appear
    const boxHeadings = Array.from(container.querySelectorAll('span')).filter(
      (el) => el.children.length === 0 && el.textContent === 'How to Reach 100/100'
    );
    expect(boxHeadings).toHaveLength(8);
    expect(container.querySelectorAll('button[aria-label$="100/100 fixes"]')).toHaveLength(8);
    expect(container.textContent).toContain('00:00-00:02: Open with final night photo result first.');

    // Per-card Copy button works and shows Copied!
    const hookCopyBtn = container.querySelector(
      'button[aria-label="Copy Hook Strength 100/100 fixes"]'
    ) as HTMLButtonElement;
    expect(hookCopyBtn).not.toBeNull();
    await act(async () => {
      hookCopyBtn.click();
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText.mock.calls[0][0]).toContain('Hook Strength (82/100 -> How to Reach 100/100)');
    expect(hookCopyBtn.textContent).toContain('Copied!');

    // Copy All 100/100 Fixes button works and omits 100/100 Visual Quality
    const copyAllBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Copy All 100/100 Fixes')
    ) as HTMLButtonElement;
    expect(copyAllBtn).toBeDefined();
    await act(async () => {
      copyAllBtn.click();
    });
    expect(writeText).toHaveBeenCalledTimes(2);
    expect(writeText.mock.calls[1][0]).toContain('How to Reach 100/100 Checklist');
    expect(writeText.mock.calls[1][0]).toContain('Hook Strength');
    expect(writeText.mock.calls[1][0]).not.toContain('Visual Quality');
    expect(copyAllBtn.textContent).toContain('Copied All Fixes!');

    await act(async () => {
      root.unmount();
    });
  });

  it('clears stale metadata and active analysis when switching synced videos, pasting a new URL, or picking a local file', async () => {
    const now = new Date().toISOString();
    const makeSec = (score: number) => ({
      score,
      summary: `Summary ${score}`,
      findings: [`00:01 - Finding ${score}`],
      toReach100: [`00:02 - Fix ${score}`],
      epistemicType: 'AI_QUALITATIVE_JUDGMENT' as const,
    });

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/youtube/video-info')) {
        return new Response(
          JSON.stringify({
            youtubeVideoId: 'dQw4w9WgXcQ',
            title: 'Fresh Pasted Video Title',
            description: 'Fresh description from YouTube',
            durationSeconds: 212,
            format: 'long',
          }),
          { status: 200 }
        );
      }
      return new Response('{}', { status: 404 });
    });

    const settings: UserSettings = {
      id: 'user_settings',
      ownerId: 'u1',
      preferredLanguage: 'hinglish',
      targetAudience: 'IN',
      defaultFormat: 'auto',
      allowExternalVideoProcessing: true,
      createdAt: now,
      updatedAt: now,
    };

    const videos: Video[] = [
      {
        id: 'yt_vidA1234567',
        ownerId: 'u1',
        source: 'youtube',
        youtubeVideoId: 'vidA1234567',
        title: 'First Synced Video',
        description: 'Desc A',
        durationSeconds: 45,
        format: 'shorts',
        language: 'hinglish',
        uploadStatus: 'ANALYZED',
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'yt_vidB7654321',
        ownerId: 'u1',
        source: 'youtube',
        youtubeVideoId: 'vidB7654321',
        title: 'Second Synced Video',
        description: 'Desc B',
        durationSeconds: 180,
        format: 'long',
        language: 'en',
        uploadStatus: 'UPLOADED',
        createdAt: now,
        updatedAt: now,
      },
    ];

    const analyses: VideoAnalysis[] = [
      {
        id: 'ana_vidA',
        ownerId: 'u1',
        videoId: 'yt_vidA1234567',
        version: 1,
        status: 'ANALYZED',
        modelUsed: 'gemini-3.5-flash-lite',
        processingMode: 'FULL_VIDEO_GEMINI',
        overallScore: 81,
        confidence: 'HIGH',
        summary: 'Report for Video A',
        hookStrength: makeSec(81),
        pacingAnalysis: makeSec(81),
        storytellingQuality: makeSec(81),
        sceneAnalysis: makeSec(81),
        dialogueAnalysis: makeSec(81),
        audioAnalysis: makeSec(81),
        visualQuality: makeSec(81),
        editingQuality: makeSec(81),
        subtitleAnalysis: makeSec(81),
        improvementSuggestions: [],
        evidence: [],
        limitations: [],
        createdAt: now,
        updatedAt: now,
      },
    ];

    container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <VideoAnalyzerPage
          settings={settings}
          analyses={analyses}
          videos={videos}
          onRefreshDb={async () => {}}
        />
      );
    });

    const selectEl = container.querySelector('select') as HTMLSelectElement;
    const ytInput = container.querySelector('input[placeholder*="youtube.com"]') as HTMLInputElement;
    const titleInput = container.querySelector('input[placeholder*="Motorola"]') as HTMLInputElement;
    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;

    const setInputValue = (el: HTMLInputElement | HTMLSelectElement, val: string) => {
      const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      setter?.call(el, val);
      el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
    };

    // 1. Select Video A -> shows First Synced Video and its analysis
    await act(async () => {
      setInputValue(selectEl, 'yt_vidA1234567');
    });
    expect(titleInput.value).toBe('First Synced Video');
    expect(container.textContent).toContain('Analysis v1 — First Synced Video');

    // 2. Switch to Video B (which has NO analysis yet) -> clears Video A's report and updates title
    await act(async () => {
      setInputValue(selectEl, 'yt_vidB7654321');
    });
    expect(titleInput.value).toBe('Second Synced Video');
    expect(container.textContent).not.toContain('Analysis v1 — First Synced Video');

    // 3. Switch back to Custom Upload / Paste URL -> clears Video B title & URL completely
    await act(async () => {
      setInputValue(selectEl, '');
    });
    expect(titleInput.value).toBe('');
    expect(ytInput.value).toBe('');

    // 4. Paste a new YouTube URL -> hydrates title from /api/youtube/video-info
    await act(async () => {
      setInputValue(ytInput, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/api/youtube/video-info?videoId=dQw4w9WgXcQ'),
      expect.anything()
    );
    expect(titleInput.value).toBe('Fresh Pasted Video Title');

    // 5. Pick a local MP4 file -> clears pasted YouTube URL and replaces title with new filename
    const file = new File([new Uint8Array([0, 0, 0, 20, 102, 116, 121, 112])], 'my_new_cut.mp4', {
      type: 'video/mp4',
    });
    Object.defineProperty(fileInput, 'files', { value: [file], configurable: true });
    await act(async () => {
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(ytInput.value).toBe('');
    expect(titleInput.value).toBe('my_new_cut');

    await act(async () => {
      root.unmount();
    });
  });
});

