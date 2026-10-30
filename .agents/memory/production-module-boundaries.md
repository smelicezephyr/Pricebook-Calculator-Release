---
name: Production module boundaries
description: Preserve dependency-relative assets and native module exports in the CommonJS production server.
---

Keep the existing CommonJS production entrypoint unless a broader migration is
explicitly requested. Consider root-workspace dependencies as well as the
artifact's own manifest when deciding which runtime packages to externalize.

**Why:** An ESM-aware dependency installed at the workspace root bypassed the
artifact-only externalization list. Bundling erased its module URL and caused an
immediate startup crash even though compilation succeeded. Its migrator also
needs paths relative to its own installed package, not the application entrypoint.

**How to apply:** Prefer a dependency's native conditional CommonJS export over
injecting an application-file URL into dependency code. Validate actual production
entrypoints and static assets, not only builds. Keep provider traffic disabled
during startup-only checks and preserve the working development tunnel.
