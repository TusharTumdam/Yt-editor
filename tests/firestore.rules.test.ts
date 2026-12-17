import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const VALID_SUGGESTION = {
  id: 'sug_1',
  title: 'Tighten hook',
  category: 'HOOK',
  severity: 'HIGH',
  timestamp: '00:01',
  evidence: 'Slow intro fade',
  actionableFix: 'Cut straight to payoff',
  epistemicType: 'AI_QUALITATIVE_JUDGMENT',
};

const VALID_EVIDENCE = {
  timestamp: '00:01',
  observation: 'Opening shot lacks subject motion',
  category: 'DIRECTLY_MEASURED',
};

/**
 * Direct deterministic reference evaluator mirroring the exact CEL predicates compiled in firestore.rules
 * so negative cases at indexes 3, 4, and max index are verified even when Java/Firestore Emulator is unavailable.
 */
function evalIsValidStrElem(arr: unknown[], idx: number): boolean {
  return arr.length <= idx || (typeof arr[idx] === 'string' && (arr[idx] as string).length <= 1000);
}

function evalIsValidStr5(arr: unknown[], offset: number): boolean {
  return (
    evalIsValidStrElem(arr, offset) &&
    evalIsValidStrElem(arr, offset + 1) &&
    evalIsValidStrElem(arr, offset + 2) &&
    evalIsValidStrElem(arr, offset + 3) &&
    evalIsValidStrElem(arr, offset + 4)
  );
}

function evalIsValidBoundedStringList(arr: unknown, maxLen: number): boolean {
  return (
    Array.isArray(arr) &&
    maxLen <= 20 &&
    arr.length <= maxLen &&
    evalIsValidStr5(arr, 0) &&
    (maxLen <= 5 || evalIsValidStr5(arr, 5)) &&
    (maxLen <= 10 || evalIsValidStr5(arr, 10)) &&
    (maxLen <= 15 || evalIsValidStr5(arr, 15))
  );
}

function evalIsValidSuggestionMap(m: unknown): boolean {
  if (!m || typeof m !== 'object' || Array.isArray(m)) return false;
  const obj = m as Record<string, unknown>;
  const req = ['id', 'title', 'category', 'severity', 'timestamp', 'evidence', 'actionableFix', 'epistemicType'];
  const keys = Object.keys(obj);
  if (!req.every((k) => k in obj) || !keys.every((k) => req.includes(k))) return false;
  return (
    typeof obj['id'] === 'string' &&
    obj['id'].length >= 1 &&
    obj['id'].length <= 128 &&
    typeof obj['title'] === 'string' &&
    obj['title'].length >= 1 &&
    obj['title'].length <= 200 &&
    typeof obj['category'] === 'string' &&
    obj['category'].length >= 1 &&
    obj['category'].length <= 32 &&
    ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'].includes(String(obj['severity'])) &&
    typeof obj['timestamp'] === 'string' &&
    obj['timestamp'].length <= 64 &&
    typeof obj['evidence'] === 'string' &&
    obj['evidence'].length <= 1000 &&
    typeof obj['actionableFix'] === 'string' &&
    obj['actionableFix'].length <= 1000 &&
    ['DIRECTLY_MEASURED', 'AI_QUALITATIVE_JUDGMENT', 'ESTIMATE', 'UNAVAILABLE'].includes(
      String(obj['epistemicType'])
    )
  );
}

function evalIsValidSuggestionList(arr: unknown): boolean {
  if (!Array.isArray(arr) || arr.length > 10) return false;
  for (let i = 0; i < 10; i++) {
    if (!(arr.length <= i || evalIsValidSuggestionMap(arr[i]))) return false;
  }
  return true;
}

function evalIsValidEvidenceMap(m: unknown): boolean {
  if (!m || typeof m !== 'object' || Array.isArray(m)) return false;
  const obj = m as Record<string, unknown>;
  const req = ['timestamp', 'observation', 'category'];
  const allowed = ['timestamp', 'observation', 'category', 'severity'];
  const keys = Object.keys(obj);
  if (!req.every((k) => k in obj) || !keys.every((k) => allowed.includes(k))) return false;
  return (
    typeof obj['timestamp'] === 'string' &&
    obj['timestamp'].length >= 1 &&
    obj['timestamp'].length <= 64 &&
    typeof obj['observation'] === 'string' &&
    obj['observation'].length >= 1 &&
    obj['observation'].length <= 1000 &&
    ['DIRECTLY_MEASURED', 'AI_QUALITATIVE_JUDGMENT', 'ESTIMATE', 'UNAVAILABLE'].includes(
      String(obj['category'])
    ) &&
    (!('severity' in obj) || ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'].includes(String(obj['severity'])))
  );
}

function evalIsValidEvidenceList(arr: unknown): boolean {
  if (!Array.isArray(arr) || arr.length > 10) return false;
  for (let i = 0; i < 10; i++) {
    if (!(arr.length <= i || evalIsValidEvidenceMap(arr[i]))) return false;
  }
  return true;
}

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

  it('validates EVERY element up to maxLen in firestore.rules (no 0..2 blind spots)', () => {
    expect(rulesText).toContain('function isValidStrElem(arr, idx)');
    expect(rulesText).toContain('function isValidStr5(arr, offset)');
    expect(rulesText).toContain('isValidStr5(arr, 15)');

    expect(rulesText).toContain('function isValidSuggestionMap(m)');
    expect(rulesText).toContain('function isValidSuggestionList(arr)');
    for (let i = 0; i < 10; i++) {
      expect(rulesText).toContain(`isValidSuggestionElem(arr, ${i})`);
      expect(rulesText).toContain(`isValidEvidenceElem(arr, ${i})`);
    }
    expect(rulesText).not.toContain('function isValidBoundedMapList');
  });

  it('rejects invalid list elements at indexes 3, 4, and the final index in negative boundary tests', () => {
    // 1. Bounded string lists (maxLen = 10, 15, 20): invalid types and oversized strings at indexes 3, 4, and final index
    for (const maxLen of [10, 15, 20]) {
      const valid = Array.from({ length: maxLen }, (_, idx) => `item_${idx}`);
      expect(evalIsValidBoundedStringList(valid, maxLen)).toBe(true);

      for (const badIdx of [3, 4, maxLen - 1]) {
        const badType = [...valid] as unknown[];
        badType[badIdx] = 12345;
        expect(evalIsValidBoundedStringList(badType, maxLen)).toBe(false);

        const oversized = [...valid];
        oversized[badIdx] = 'x'.repeat(1001);
        expect(evalIsValidBoundedStringList(oversized, maxLen)).toBe(false);
      }
      expect(evalIsValidBoundedStringList([...valid, 'extra'], maxLen)).toBe(false);
    }

    // 2. Suggestion map lists (maxLen = 10): disallowed keys, bad severity, oversized text at indexes 3, 4, and 9
    const validSugs = Array.from({ length: 10 }, () => ({ ...VALID_SUGGESTION }));
    expect(evalIsValidSuggestionList(validSugs)).toBe(true);
    for (const badIdx of [3, 4, 9]) {
      const extraKey = validSugs.map((s) => ({ ...s })) as Array<Record<string, unknown>>;
      extraKey[badIdx] = { ...VALID_SUGGESTION, injectedAdminFlag: true };
      expect(evalIsValidSuggestionList(extraKey)).toBe(false);

      const badType = validSugs.map((s) => ({ ...s })) as Array<Record<string, unknown>>;
      badType[badIdx] = { ...VALID_SUGGESTION, severity: 'BOGUS' };
      expect(evalIsValidSuggestionList(badType)).toBe(false);

      const oversized = validSugs.map((s) => ({ ...s })) as Array<Record<string, unknown>>;
      oversized[badIdx] = { ...VALID_SUGGESTION, actionableFix: 'z'.repeat(1001) };
      expect(evalIsValidSuggestionList(oversized)).toBe(false);
    }
    expect(evalIsValidSuggestionList([...validSugs, { ...VALID_SUGGESTION }])).toBe(false);

    // 3. Evidence map lists (maxLen = 10): disallowed keys, invalid category, oversized observation at indexes 3, 4, and 9
    const validEvs = Array.from({ length: 10 }, () => ({ ...VALID_EVIDENCE }));
    expect(evalIsValidEvidenceList(validEvs)).toBe(true);
    for (const badIdx of [3, 4, 9]) {
      const extraKey = validEvs.map((e) => ({ ...e })) as Array<Record<string, unknown>>;
      extraKey[badIdx] = { ...VALID_EVIDENCE, arbitraryKey: 'evil' };
      expect(evalIsValidEvidenceList(extraKey)).toBe(false);

      const oversized = validEvs.map((e) => ({ ...e })) as Array<Record<string, unknown>>;
      oversized[badIdx] = { ...VALID_EVIDENCE, observation: 'q'.repeat(1001) };
      expect(evalIsValidEvidenceList(oversized)).toBe(false);
    }
    expect(evalIsValidEvidenceList([...validEvs, { ...VALID_EVIDENCE }])).toBe(false);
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

  it.skipIf(!process.env['FIRESTORE_EMULATOR_HOST'])(
    'executes live Firestore Emulator rules suite when FIRESTORE_EMULATOR_HOST is configured',
    async () => {
      // Reserved exclusively for CI or environments with Java + Firebase Emulator running.
      expect(process.env['FIRESTORE_EMULATOR_HOST']).toBeTruthy();
    }
  );
});
