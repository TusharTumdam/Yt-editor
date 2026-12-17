import { useState } from 'react';
import { Layout } from './components/Layout.tsx';
import { useCreatorStore } from './hooks/useCreatorStore.ts';
import {
  ChannelAuditPage,
  ChannelOverviewPage,
  MyVideosPage,
} from './pages/ChannelPages.tsx';
import { CheckNextVideoPage, ComparisonPage } from './pages/CheckAndComparePages.tsx';
import { ConnectYouTubePage } from './pages/ConnectYouTubePage.tsx';
import { DashboardPage } from './pages/DashboardPage.tsx';
import {
  AudienceIntelligencePage,
  NextVideoPlannerPage,
  SeoStudioPage,
} from './pages/GrowthPages.tsx';
import { ReportsPage, SettingsPage } from './pages/ReportsAndSettingsPages.tsx';
import { VideoAnalyzerPage } from './pages/VideoAnalyzerPage.tsx';
import type { AppPageId } from './types/domain.ts';

export function App() {
  const [activePage, setActivePage] = useState<AppPageId>('dashboard');
  const [selectedAnalyzerVideoId, setSelectedAnalyzerVideoId] = useState<string | null>(null);
  const store = useCreatorStore();

  const handleAnalyzeVideo = (videoId: string) => {
    setSelectedAnalyzerVideoId(videoId);
    setActivePage('video-analyzer');
  };

  const renderPage = () => {
    switch (activePage) {
      case 'dashboard':
        return (
          <DashboardPage
            health={store.health}
            ytStatus={store.ytStatus}
            storageMode={store.storageMode}
            channels={store.channels}
            videos={store.videos}
            analyses={store.analyses}
            reports={store.reports}
            loading={store.loading}
            onNavigate={setActivePage}
          />
        );
      case 'connect-youtube':
        return (
          <ConnectYouTubePage
            firebaseUser={store.firebaseUser}
            storageMode={store.storageMode}
            ytStatus={store.ytStatus}
            onRefreshStatus={store.refreshSystemStatus}
            onRefreshDb={store.refreshDatabase}
          />
        );
      case 'channel-overview':
        return (
          <ChannelOverviewPage
            ytStatus={store.ytStatus}
            channels={store.channels}
            videos={store.videos}
            audits={store.audits}
            onRefreshDb={store.refreshDatabase}
            onNavigate={setActivePage}
          />
        );
      case 'channel-audit':
        return (
          <ChannelAuditPage
            ytStatus={store.ytStatus}
            channels={store.channels}
            videos={store.videos}
            audits={store.audits}
            onRefreshDb={store.refreshDatabase}
            onNavigate={setActivePage}
          />
        );
      case 'my-videos':
        return (
          <MyVideosPage
            ytStatus={store.ytStatus}
            channels={store.channels}
            videos={store.videos}
            audits={store.audits}
            onRefreshDb={store.refreshDatabase}
            onNavigate={setActivePage}
            onAnalyzeVideo={handleAnalyzeVideo}
          />
        );
      case 'video-analyzer':
        return (
          <VideoAnalyzerPage
            settings={store.settings}
            analyses={store.analyses}
            videos={store.videos}
            initialVideoId={selectedAnalyzerVideoId}
            onConsumeInitialVideo={() => setSelectedAnalyzerVideoId(null)}
            onRefreshDb={store.refreshDatabase}
          />
        );
      case 'check-next-video':
        return (
          <CheckNextVideoPage
            videos={store.videos}
            analyses={store.analyses}
            comparisons={store.comparisons}
            improvements={store.improvements}
            performances={store.performances}
            onRefreshDb={store.refreshDatabase}
            onNavigate={setActivePage}
          />
        );
      case 'comparison':
        return (
          <ComparisonPage
            videos={store.videos}
            analyses={store.analyses}
            comparisons={store.comparisons}
            improvements={store.improvements}
            performances={store.performances}
            onRefreshDb={store.refreshDatabase}
            onNavigate={setActivePage}
          />
        );
      case 'audience-intelligence':
        return (
          <AudienceIntelligencePage
            ytStatus={store.ytStatus}
            onNavigate={setActivePage}
          />
        );
      case 'seo-studio':
        return <SeoStudioPage settings={store.settings} />;
      case 'next-video-planner':
        return (
          <NextVideoPlannerPage
            videos={store.videos}
            improvements={store.improvements}
            onRefreshDb={store.refreshDatabase}
            onNavigate={setActivePage}
          />
        );
      case 'reports':
        return <ReportsPage reports={store.reports} onNavigate={setActivePage} />;
      case 'settings':
        return (
          <SettingsPage
            settings={store.settings}
            health={store.health}
            ytStatus={store.ytStatus}
            storageMode={store.storageMode}
            onUpdateSettings={store.updateUserSettings}
            onRefreshStatus={store.refreshSystemStatus}
          />
        );
    }
  };

  return (
    <Layout
      activePage={activePage}
      onNavigate={setActivePage}
      storageMode={store.storageMode}
      youtubeConnected={store.ytStatus.connected}
    >
      {store.dbError && (
        <div
          role="alert"
          className="mb-4 rounded-lg border border-rose-500/30 bg-rose-500/10 p-3 text-sm text-rose-300"
        >
          Database notice: {store.dbError}
        </div>
      )}
      {renderPage()}
    </Layout>
  );
}

export default App;
