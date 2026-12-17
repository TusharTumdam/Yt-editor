import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

describe('Firestore Security Rules & Blueprint Integrity', () => {
  const rulesText = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');
  const blueprint = JSON.parse(
    fs.readFileSync(path.resolve(process.cwd(), 'firebase-blueprint.json'), 'utf8')
  ) as {
    entities: Record<string, unknown>;
    firestore: Record<string, unknown>;
  };

  const requiredCollections = [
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
  ];

  it('defines all 10 required collections in both firebase-blueprint.json and firestore.rules', () => {
    const blueprintPaths = Object.keys(blueprint.firestore);
    for (const col of requiredCollections) {
      expect(blueprintPaths.some((p) => p.startsWith(`/${col}/`))).toBe(true);
      expect(rulesText).toContain(`match /${col}/`);
    }
  });

  it('enforces global default-deny catch-all and email_verified verification', () => {
    expect(rulesText).toContain('match /{document=**} {\n      allow read, write: if false;\n    }');
    expect(rulesText).toContain('request.auth.token.email_verified == true');
  });

  it('blocks PII user enumeration and enforces path ID + timestamp integrity', () => {
    expect(rulesText).toMatch(/match \/users\/\{userId\}[\s\S]*allow list: if false;/);
    expect(rulesText).toContain('function isValidId(id)');
    expect(rulesText).toContain('incoming().createdAt == request.time');
    expect(rulesText).toContain('incoming().updatedAt == request.time');
    expect(rulesText).toContain("existing().status != 'ANALYZED'");
    expect(rulesText).toContain("existing().status != 'COMPLETED'");
    expect(rulesText).toContain(
      'isVerifiedUser() && (resource == null || existing().ownerId == request.auth.uid)'
    );
  });

  it('validates nested analysis sections, metadata maps, and cross-document ownership bindings', () => {
    expect(rulesText).toContain('function isValidAnalysisSection(sec)');
    expect(rulesText).toContain('function isValidVideoMetadataMap(meta)');
    expect(rulesText).toContain(
      'get(/databases/$(database)/documents/videos/$(incoming().baselineVideoId)).data.ownerId == request.auth.uid'
    );
    expect(rulesText).toContain(
      'get(/databases/$(database)/documents/video_analyses/$(incoming().analysisId)).data.ownerId == request.auth.uid'
    );
    expect(rulesText).toContain(
      'get(/databases/$(database)/documents/channels/$(incoming().channelId)).data.ownerId == request.auth.uid'
    );
  });
});
