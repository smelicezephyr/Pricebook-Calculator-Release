---
name: Workspace encryption key lifecycle
description: Credential encryption key stability and identity-separated ServiceTitan token caching.
---

Credential encryption must use a stable server-managed key. Without a dedicated workspace key, the application derives a separate encryption key from the existing session secret.

**Why:** The user declined additional credential requests; using domain-separated derivation permits secure onboarding with the existing configured secret. Changing either the dedicated key or the fallback session secret makes previously encrypted credentials unreadable unless re-encrypted first.

**How to apply:** Treat session-secret rotation as an encryption-key migration when no dedicated key was used. Do not add a dedicated key after credentials are saved without a deliberate re-encryption process.

ServiceTitan access tokens must be separated by workspace and actual credentials, including during onboarding before tenant records exist.

**Why:** Draft connections do not necessarily have a persisted tenant ID; caching solely by that ID can share an undefined cache entry across customers and retain revoked credentials.

**How to apply:** Keep credential-aware token cache keys and avoid logging API response bodies that may contain credentials.
