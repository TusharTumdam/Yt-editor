# NOVA YOUTUBE AI — Security Specification (Phase 0)

## 1. Data Invariants
1. **Strict Ownership Isolation**: Every record across `users`, `channels`, `videos`, `video_analyses`, `channel_audits`, `video_comparisons`, `improvement_history`, `actual_performance`, `reports`, and `settings` MUST carry an `ownerId` matching `request.auth.uid`.
2. **Verified Identity**: All writes and private reads require `request.auth != null && request.auth.token.email_verified == true`.
3. **Immutable Ownership & Creation Timestamps**: `ownerId` and `createdAt` cannot be mutated after document creation (`incoming().ownerId == existing().ownerId && incoming().createdAt == existing().createdAt`).
4. **Server-Enforced Temporal Integrity**: `createdAt` (on create) and `updatedAt` (on create/update) MUST equal `request.time`.
5. **Path Variable Hardening**: Single-document operations validate `isValidId(docId)` (`<= 128` chars, `^[a-zA-Z0-9_\-]+$`).
6. **Bounded Payloads & No Shadow Fields**: Every entity validates exact `keys().hasAll(...)` and `keys().hasOnly(...)`, string `.size()` caps, and bounded array `.size()` caps.
7. **PII Isolation**: `users/{userId}` disables `list` completely (`allow list: if false;`) and restricts `get` strictly to `request.auth.uid == userId`.
8. **Terminal State Locking**: `video_analyses` and `channel_audits` cannot overwrite terminal `ANALYZED`/`COMPLETED` records to avoid silent history tampering; new analyses create new versioned documents.
9. **No Client Token Storage**: OAuth access tokens, refresh tokens, and client secrets are never written to Firestore, IndexedDB, or `localStorage`.

## 2. The "Dirty Dozen" Adversarial Payloads
1. **Identity Spoofing on Create**: Creating `/videos/vid1` with `ownerId: "victim_uid"` while authenticated as `attacker_uid` -> MUST FAIL (`PERMISSION_DENIED`).
2. **Shadow Field Injection (Privilege Escalation)**: Creating `/users/attacker_uid` with extra `isAdmin: true` or `role: "admin"` -> MUST FAIL via `hasOnly()`.
3. **Unverified Email Bypass**: Attempting create/update when `request.auth.token.email_verified == false` -> MUST FAIL.
4. **ID Poisoning**: Creating `/videos/${"A".repeat(300)}` -> MUST FAIL via `isValidId()`.
5. **Blanket List Scraping**: Listing `/videos` without `where('ownerId', '==', uid)` -> MUST FAIL via `allow list: if isSignedIn() && resource.data.ownerId == request.auth.uid`.
6. **PII User Enumeration**: Listing `/users` -> MUST FAIL (`allow list: if false`).
7. **Cross-Tenant PII Read**: Reading `/users/victim_uid` as `attacker_uid` -> MUST FAIL.
8. **Immutable Field Mutation**: Updating `/videos/vid1` to change `ownerId` or `createdAt` -> MUST FAIL.
9. **Client Timestamp Forgery**: Creating `/reports/rep1` with `createdAt: "2020-01-01T00:00:00Z"` instead of `request.time` -> MUST FAIL.
10. **Value Poisoning on Update**: Updating `/videos/vid1` title with a 50KB string (`> 200` chars) -> MUST FAIL because `isValidVideo(incoming())` wraps `allow update`.
11. **Array Exhaustion**: Updating `/reports/rep1` with 100 items in `strengths` (`> 15`) -> MUST FAIL.
12. **Terminal State Overwrite**: Mutating a `video_analyses` doc whose `existing().status == "ANALYZED"` -> MUST FAIL.
