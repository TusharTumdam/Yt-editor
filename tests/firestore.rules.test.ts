import fs from 'node:fs';
import path from 'node:path';
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import firebase from 'firebase/compat/app';
import 'firebase/compat/firestore';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const PROJECT_ID = process.env['GCLOUD_PROJECT'] || 'demo-yt-editor';
const REQUIRED_COLLECTIONS = [
  'users',
  'channels',
  'videos',
  'video_analyses',
  'channel_audits',
  'video_comparisons',
  'improvement_history',
  'actual_performance',
  'reports',
  'settings',
] as const;

const ts = () => firebase.firestore.FieldValue.serverTimestamp();

function makeSection(score = 84, overrides: Record<string, unknown> = {}) {
  return {
    score,
    summary: 'Grounded observation from multimodal playback.',
    findings: ['00:01 - Opening subject framing check'],
    toReach100: score < 100 ? ['00:02 - Tighten transition cut'] : [],
    epistemicType: 'AI_QUALITATIVE_JUDGMENT',
    ...overrides,
  };
}

function makeSuggestion(index = 0, overrides: Record<string, unknown> = {}) {
  return {
    id: `sug_${index}`,
    title: `Improve pacing at segment ${index}`,
    category: 'PACING',
    severity: 'HIGH',
    timestamp: `00:0${index % 9}`,
    evidence: 'Observed pause before topic shift.',
    actionableFix: 'Trim 1.2s dead air before transition.',
    epistemicType: 'AI_QUALITATIVE_JUDGMENT',
    ...overrides,
  };
}

function makeEvidence(index = 0, overrides: Record<string, unknown> = {}) {
  return {
    timestamp: `00:0${index % 9}`,
    observation: `Observed visual cut ${index}`,
    category: 'DIRECTLY_MEASURED',
    ...overrides,
  };
}

function makeVideoAnalysisDoc(
  ownerId: string,
  id = 'ana_1',
  videoId = 'vid_1',
  overrides: Record<string, unknown> = {}
) {
  return {
    id,
    ownerId,
    videoId,
    version: 1,
    status: 'ANALYZED',
    modelUsed: 'gemini-4-hydrogen',
    processingMode: 'FULL_VIDEO_GEMINI',
    overallScore: 84,
    confidence: 'HIGH',
    summary: 'Multimodal analysis grounded in full video playback.',
    videoMetadata: {
      title: 'Moto G85 Camera Test',
      duration_seconds: 42,
      format: 'shorts',
      language: 'en',
      processing_mode: 'FULL_VIDEO_GEMINI',
    },
    limitations: [],
    createdAt: ts(),
    updatedAt: ts(),
    ...overrides,
  };
}

async function writeSubcollectionAnalysis(
  db: any,
  ownerId: string,
  id: string,
  videoId = 'vid_1',
  overrides: Record<string, unknown> = {},
  sectionFindings?: string[] | unknown[],
  suggestions?: any[],
  evidence?: any[]
) {
  const docData = makeVideoAnalysisDoc(ownerId, id, videoId, overrides);
  const ref = db.collection('video_analyses').doc(id);
  await ref.set({ ...docData, createdAt: docData.createdAt || ts(), updatedAt: docData.updatedAt || ts() });

  const findings = sectionFindings || ['00:01 - Opening subject framing check'];
  await ref.collection('sections').doc('sceneAnalysis').set({
    score: 85,
    summary: 'Grounded observation from multimodal playback.',
    findings,
    toReach100: ['00:02 - Tighten transition cut'],
    epistemicType: 'AI_QUALITATIVE_JUDGMENT',
  });

  const sugList = suggestions || [makeSuggestion(0)];
  for (let i = 0; i < sugList.length; i++) {
    const s = sugList[i];
    const sId = s.id || `sug_${i}`;
    await ref.collection('suggestions').doc(sId).set({ ...s, id: sId });
  }

  const evList = evidence || [makeEvidence(0)];
  for (let i = 0; i < evList.length; i++) {
    const e = evList[i];
    await ref.collection('evidence').doc(`ev_${i}`).set(e);
  }
}

function makeReportDoc(
  ownerId: string,
  id = 'rep_1',
  videoId = 'vid_1',
  analysisId = 'ana_1',
  overrides: Record<string, unknown> = {}
) {
  return {
    id,
    ownerId,
    videoId,
    analysisId,
    videoTitle: 'Moto G85 Camera Test',
    overallScore: 84,
    strengths: ['Strong first frame'],
    weaknesses: ['Mid-roll pacing dip'],
    timestampedIssues: ['00:12 - Audio level drop'],
    priorityImprovements: ['Tighten 00:10-00:14 cut'],
    dataLimitations: [],
    recommendedNextSteps: ['Export revised cut'],
    createdAt: ts(),
    updatedAt: ts(),
    ...overrides,
  };
}

describe('Live Firestore Emulator Security Rules (@firebase/rules-unit-testing)', () => {
  let testEnv: RulesTestEnvironment;

  beforeAll(async () => {
    const rawHost = process.env['FIRESTORE_EMULATOR_HOST'] || '127.0.0.1:8080';
    const [host, portStr] = rawHost.split(':');
    const port = Number(portStr) || 8080;
    const rules = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');

    testEnv = await initializeTestEnvironment({
      projectId: PROJECT_ID,
      firestore: {
        rules,
        host,
        port,
      },
    });
  });

  beforeEach(async () => {
    await testEnv.clearFirestore();
  });

  afterAll(async () => {
    if (testEnv) {
      await testEnv.cleanup();
    }
  });

  async function seedUserAFixtures() {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      const fixedTs = firebase.firestore.Timestamp.now();

      await db.collection('users').doc('user_a').set({
        id: 'user_a',
        ownerId: 'user_a',
        displayName: 'Creator A',
        email: 'a@example.com',
        preferredLanguage: 'en',
        targetRegion: 'US',
        createdAt: fixedTs,
        updatedAt: fixedTs,
      });

      await db.collection('channels').doc('ch_a').set({
        id: 'ch_a',
        ownerId: 'user_a',
        youtubeChannelId: 'UC_test_channel_a',
        title: 'Channel A',
        subscriberCount: 1200,
        videoCount: 14,
        viewCount: 45000,
        createdAt: fixedTs,
        updatedAt: fixedTs,
      });

      await db.collection('videos').doc('vid_a').set({
        id: 'vid_a',
        ownerId: 'user_a',
        channelId: 'ch_a',
        source: 'youtube',
        youtubeVideoId: 'Kasgea8tgnA',
        title: 'Sample Creator Video',
        durationSeconds: 42,
        format: 'shorts',
        language: 'en',
        uploadStatus: 'ANALYZED',
        createdAt: fixedTs,
        updatedAt: fixedTs,
      });

      await writeSubcollectionAnalysis(db, 'user_a', 'ana_a', 'vid_a', {
        createdAt: fixedTs,
        updatedAt: fixedTs,
      });

      await db.collection('channel_audits').doc('aud_a').set({
        id: 'aud_a',
        ownerId: 'user_a',
        channelId: 'ch_a',
        status: 'COMPLETED',
        summary: 'Audit complete.',
        recommendations: ['Upload 3 shorts/week'],
        limitations: [],
        createdAt: fixedTs,
        updatedAt: fixedTs,
      });

      await db.collection('video_comparisons').doc('cmp_a').set({
        id: 'cmp_a',
        ownerId: 'user_a',
        targetVideoId: 'vid_a',
        baselineVideoId: 'vid_a',
        comparisonType: 'version_diff',
        summary: 'Hook improved by 12 points.',
        createdAt: fixedTs,
        updatedAt: fixedTs,
      });

      await db.collection('improvement_history').doc('imp_a').set({
        id: 'imp_a',
        ownerId: 'user_a',
        videoId: 'vid_a',
        analysisId: 'ana_a',
        version: 1,
        actionTitle: 'Trim intro silence',
        category: 'HOOK',
        status: 'OPEN',
        createdAt: fixedTs,
        updatedAt: fixedTs,
      });

      await db.collection('actual_performance').doc('perf_a').set({
        id: 'perf_a',
        ownerId: 'user_a',
        videoId: 'vid_a',
        youtubeVideoId: 'Kasgea8tgnA',
        snapshotDate: '2026-12-17',
        views: 1500,
        dataAvailability: 'MEASURED',
        createdAt: fixedTs,
        updatedAt: fixedTs,
      });

      await db.collection('reports').doc('rep_a').set({
        ...makeReportDoc('user_a', 'rep_a', 'vid_a', 'ana_a'),
        createdAt: fixedTs,
        updatedAt: fixedTs,
      });

      await db.collection('settings').doc('user_a').set({
        id: 'user_a',
        ownerId: 'user_a',
        preferredLanguage: 'en',
        targetAudience: 'IN',
        defaultFormat: 'auto',
        allowExternalVideoProcessing: true,
        createdAt: fixedTs,
        updatedAt: fixedTs,
      });
    });
  }

  it('denies unauthenticated read, list, write, and delete across every required collection and enforces default-deny on unknown collections', async () => {
    await seedUserAFixtures();
    const unauthDb = testEnv.unauthenticatedContext().firestore();

    const docIds: Record<string, string> = {
      users: 'user_a',
      channels: 'ch_a',
      videos: 'vid_a',
      video_analyses: 'ana_a',
      channel_audits: 'aud_a',
      video_comparisons: 'cmp_a',
      improvement_history: 'imp_a',
      actual_performance: 'perf_a',
      reports: 'rep_a',
      settings: 'user_a',
    };

    for (const col of REQUIRED_COLLECTIONS) {
      const id = docIds[col];
      await assertFails(unauthDb.collection(col).doc(id).get());
      await assertFails(unauthDb.collection(col).get());
      await assertFails(unauthDb.collection(col).doc('new_doc').set({ id: 'new_doc' }));
      await assertFails(unauthDb.collection(col).doc(id).delete());
    }

    // Default-deny catch-all rule on unlisted collections
    await assertFails(unauthDb.collection('admin_secrets').doc('s1').get());
    await assertFails(unauthDb.collection('admin_secrets').doc('s1').set({ token: 'x' }));

    const verifiedDb = testEnv
      .authenticatedContext('user_a', { email: 'a@example.com', email_verified: true })
      .firestore();
    await assertFails(verifiedDb.collection('admin_secrets').doc('s1').get());
    await assertFails(verifiedDb.collection('admin_secrets').doc('s1').set({ token: 'x' }));
    await assertFails(verifiedDb.collection('users').get()); // explicit allow list: if false
  });

  it('denies unverified authenticated users (email_verified: false) on reads and writes', async () => {
    await seedUserAFixtures();
    const unverifiedDb = testEnv
      .authenticatedContext('user_unverified', { email: 'u@example.com', email_verified: false })
      .firestore();

    await assertFails(
      unverifiedDb.collection('users').doc('user_unverified').set({
        id: 'user_unverified',
        ownerId: 'user_unverified',
        displayName: 'Unverified',
        preferredLanguage: 'en',
        targetRegion: 'US',
        createdAt: ts(),
        updatedAt: ts(),
      })
    );
    await assertFails(
      unverifiedDb.collection('videos').doc('vid_u').set({
        id: 'vid_u',
        ownerId: 'user_unverified',
        source: 'upload',
        title: 'Blocked',
        durationSeconds: 20,
        format: 'shorts',
        language: 'en',
        uploadStatus: 'UPLOADED',
        createdAt: ts(),
        updatedAt: ts(),
      })
    );
    await assertFails(unverifiedDb.collection('videos').doc('vid_a').get());
  });

  it('allows verified users to create, read, query, update, and delete their own valid documents across collections', async () => {
    const dbA = testEnv
      .authenticatedContext('user_a', { email: 'a@example.com', email_verified: true })
      .firestore();

    await assertSucceeds(
      dbA.collection('users').doc('user_a').set({
        id: 'user_a',
        ownerId: 'user_a',
        displayName: 'Creator A',
        email: 'a@example.com',
        preferredLanguage: 'hinglish',
        targetRegion: 'BOTH',
        createdAt: ts(),
        updatedAt: ts(),
      })
    );
    await assertSucceeds(dbA.collection('users').doc('user_a').get());

    await assertSucceeds(
      dbA.collection('channels').doc('ch_a').set({
        id: 'ch_a',
        ownerId: 'user_a',
        youtubeChannelId: 'UC_a_1',
        title: 'Tech Studio',
        subscriberCount: 5000,
        videoCount: 40,
        viewCount: 250000,
        createdAt: ts(),
        updatedAt: ts(),
      })
    );

    await assertSucceeds(
      dbA.collection('videos').doc('vid_a').set({
        id: 'vid_a',
        ownerId: 'user_a',
        channelId: 'ch_a',
        source: 'youtube',
        youtubeVideoId: 'Kasgea8tgnA',
        title: 'Draft Hook Test',
        durationSeconds: 58,
        format: 'shorts',
        language: 'hinglish',
        uploadStatus: 'UPLOADED',
        createdAt: ts(),
        updatedAt: ts(),
      })
    );
    await assertSucceeds(
      dbA.collection('videos').where('ownerId', '==', 'user_a').get()
    );

    await assertSucceeds(
      dbA.collection('videos').doc('vid_a').update({
        title: 'Draft Hook Test v2',
        uploadStatus: 'ANALYZED',
        updatedAt: ts(),
      })
    );

    await assertSucceeds(
      writeSubcollectionAnalysis(dbA, 'user_a', 'ana_a', 'vid_a')
    );
    // ANALYZED analysis cannot be mutated after completion
    await assertFails(
      dbA.collection('video_analyses').doc('ana_a').update({
        summary: 'Tamper attempt',
        updatedAt: ts(),
      })
    );

    await assertSucceeds(
      dbA.collection('reports').doc('rep_a').set(makeReportDoc('user_a', 'rep_a', 'vid_a', 'ana_a'))
    );
    await assertSucceeds(dbA.collection('reports').doc('rep_a').get());
    await assertSucceeds(dbA.collection('reports').doc('rep_a').delete());
  });

  it('denies cross-user read, list, create, update, delete, and foreign reference spoofing', async () => {
    await seedUserAFixtures();
    const dbB = testEnv
      .authenticatedContext('user_b', { email: 'b@example.com', email_verified: true })
      .firestore();

    // Read / update / delete owned by user_a
    await assertFails(dbB.collection('users').doc('user_a').get());
    await assertFails(dbB.collection('videos').doc('vid_a').get());
    await assertFails(dbB.collection('video_analyses').doc('ana_a').get());
    await assertFails(dbB.collection('reports').doc('rep_a').get());
    await assertFails(
      dbB.collection('videos').where('ownerId', '==', 'user_a').get()
    );
    await assertFails(
      dbB.collection('videos').doc('vid_a').update({ title: 'Hijacked', updatedAt: ts() })
    );
    await assertFails(dbB.collection('videos').doc('vid_a').delete());

    // Cannot create with spoofed ownerId
    await assertFails(
      dbB.collection('reports').doc('rep_spoof').set(makeReportDoc('user_a', 'rep_spoof', 'vid_a', 'ana_a'))
    );

    // Cannot link user_b's report or analysis to user_a's video
    await assertFails(
      dbB
        .collection('video_analyses')
        .doc('ana_foreign_vid')
        .set(makeVideoAnalysisDoc('user_b', 'ana_foreign_vid', 'vid_a'))
    );
    await assertFails(
      dbB.collection('reports').doc('rep_foreign').set(makeReportDoc('user_b', 'rep_foreign', 'vid_a', 'ana_a'))
    );
  });

  it('validates EVERY element in bounded lists and rejects invalid elements at indexes 3, 4, and the final index', async () => {
    await seedUserAFixtures();
    const dbA = testEnv
      .authenticatedContext('user_a', { email: 'a@example.com', email_verified: true })
      .firestore();

    // 1. Bounded string list (reports.strengths: maxLen = 15, final index = 14)
    const valid15Strings = Array.from({ length: 15 }, (_, idx) => `Strength item ${idx}`);
    await assertSucceeds(
      dbA
        .collection('reports')
        .doc('rep_list_ok')
        .set(makeReportDoc('user_a', 'rep_list_ok', 'vid_a', 'ana_a', { strengths: valid15Strings }))
    );

    for (const badIdx of [3, 4, 14]) {
      const badType = [...valid15Strings] as unknown[];
      badType[badIdx] = 99999;
      await assertFails(
        dbA
          .collection('reports')
          .doc(`rep_bad_type_${badIdx}`)
          .set(makeReportDoc('user_a', `rep_bad_type_${badIdx}`, 'vid_a', 'ana_a', { strengths: badType }))
      );

      const oversizedItem = [...valid15Strings];
      oversizedItem[badIdx] = 'x'.repeat(1001);
      await assertFails(
        dbA
          .collection('reports')
          .doc(`rep_oversize_${badIdx}`)
          .set(makeReportDoc('user_a', `rep_oversize_${badIdx}`, 'vid_a', 'ana_a', { strengths: oversizedItem }))
      );
    }

    // Exceeding maxLen = 15 fails
    await assertFails(
      dbA
        .collection('reports')
        .doc('rep_over_cap')
        .set(
          makeReportDoc('user_a', 'rep_over_cap', 'vid_a', 'ana_a', {
            strengths: [...valid15Strings, 'extra_16th'],
          })
        )
    );

    // 2. Bounded string list up to maxLen = 20 (sceneAnalysis.findings: final index = 19)
    const valid20Findings = Array.from({ length: 20 }, (_, idx) => `Finding ${idx}`);
    await assertSucceeds(
      writeSubcollectionAnalysis(dbA, 'user_a', 'ana_20_ok', 'vid_a', {}, valid20Findings)
    );
    for (const badIdx of [3, 4, 19]) {
      const badFindings = [...valid20Findings] as unknown[];
      badFindings[badIdx] = { unexpected: 'object' };
      await assertFails(
        writeSubcollectionAnalysis(dbA, 'user_a', `ana_20_bad_${badIdx}`, 'vid_a', {}, badFindings)
      );
    }

    // 3. Bounded map lists (improvementSuggestions & evidence: maxLen = 10, final index = 9)
    const valid10Suggestions = Array.from({ length: 10 }, (_, idx) => makeSuggestion(idx));
    const valid10Evidence = Array.from({ length: 10 }, (_, idx) => makeEvidence(idx));
    await assertSucceeds(
      writeSubcollectionAnalysis(dbA, 'user_a', 'ana_maps_ok', 'vid_a', {}, undefined, valid10Suggestions, valid10Evidence)
    );

    for (const badIdx of [3, 4, 9]) {
      // Unexpected extra key on suggestion map at badIdx
      const extraKeySugs = valid10Suggestions.map((s) => ({ ...s })) as Array<Record<string, unknown>>;
      extraKeySugs[badIdx] = makeSuggestion(badIdx, { unexpectedKey: 'evil' });
      await assertFails(
        writeSubcollectionAnalysis(dbA, 'user_a', `ana_sug_extra_${badIdx}`, 'vid_a', {}, undefined, extraKeySugs, valid10Evidence)
      );

      // Invalid enum on suggestion map at badIdx
      const badEnumSugs = valid10Suggestions.map((s) => ({ ...s })) as Array<Record<string, unknown>>;
      badEnumSugs[badIdx] = makeSuggestion(badIdx, { severity: 'BOGUS_LEVEL' });
      await assertFails(
        writeSubcollectionAnalysis(dbA, 'user_a', `ana_sug_enum_${badIdx}`, 'vid_a', {}, undefined, badEnumSugs, valid10Evidence)
      );

      // Oversized string on evidence map at badIdx
      const badEvs = valid10Evidence.map((e) => ({ ...e })) as Array<Record<string, unknown>>;
      badEvs[badIdx] = makeEvidence(badIdx, { observation: 'q'.repeat(1001) });
      await assertFails(
        writeSubcollectionAnalysis(dbA, 'user_a', `ana_ev_oversize_${badIdx}`, 'vid_a', {}, undefined, valid10Suggestions, badEvs)
      );
    }

    // Exceeding maxLen = 10 on map lists fails
    await assertFails(
      dbA.collection('video_analyses').doc('ana_sug_11').set(
        makeVideoAnalysisDoc('user_a', 'ana_sug_11', 'vid_a', {
          improvementSuggestions: [...valid10Suggestions, makeSuggestion(10)],
        })
      )
    );
  });

  it('rejects oversized top-level strings, invalid enums, and unexpected map keys', async () => {
    await seedUserAFixtures();
    const dbA = testEnv
      .authenticatedContext('user_a', { email: 'a@example.com', email_verified: true })
      .firestore();

    // Oversized title (> 200)
    await assertFails(
      dbA.collection('videos').doc('vid_long_title').set({
        id: 'vid_long_title',
        ownerId: 'user_a',
        source: 'upload',
        title: 't'.repeat(201),
        durationSeconds: 30,
        format: 'shorts',
        language: 'en',
        uploadStatus: 'UPLOADED',
        createdAt: ts(),
        updatedAt: ts(),
      })
    );

    // Invalid enum (format: 'reel')
    await assertFails(
      dbA.collection('videos').doc('vid_bad_enum').set({
        id: 'vid_bad_enum',
        ownerId: 'user_a',
        source: 'upload',
        title: 'Valid Title',
        durationSeconds: 30,
        format: 'reel',
        language: 'en',
        uploadStatus: 'UPLOADED',
        createdAt: ts(),
        updatedAt: ts(),
      })
    );

    // Unexpected top-level key
    await assertFails(
      dbA.collection('settings').doc('user_a_extra').set({
        id: 'user_a_extra',
        ownerId: 'user_a',
        preferredLanguage: 'en',
        targetAudience: 'US',
        defaultFormat: 'auto',
        allowExternalVideoProcessing: true,
        isAdmin: true,
        createdAt: ts(),
        updatedAt: ts(),
      })
    );

    // Ensure collection expectations remain explicit
    expect(REQUIRED_COLLECTIONS).toHaveLength(10);
  });
});
