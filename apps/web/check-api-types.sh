#!/usr/bin/env bash
# Regenerates apps/web/src/api/schema.generated.ts from apps/api/openapi.json and fails if the result differs from
# what git has (index, or HEAD for a clean index). Used by `npm run check-api-types` and the pre-commit hook, like
# apps/api/check-openapi.sh.
set -euo pipefail

cd "$(git rev-parse --show-toplevel)"
GENERATED="apps/web/src/api/schema.generated.ts"

npm run --silent api-types --workspace @oam/web >/dev/null 2>&1 || {
    echo "check-api-types: generation failed (run 'npm run api-types --workspace @oam/web' to see the error)" >&2
    exit 1
}

if ! git ls-files --error-unmatch "$GENERATED" >/dev/null 2>&1; then
    echo "check-api-types: $GENERATED is not tracked. Run: git add $GENERATED" >&2
    exit 1
fi

if ! git diff --quiet -- "$GENERATED"; then
    echo "check-api-types: $GENERATED changed (apps/api/openapi.json) and is not staged." >&2
    echo "                 Review the diff, then: git add $GENERATED" >&2
    git --no-pager diff --stat -- "$GENERATED" >&2
    exit 1
fi

echo "check-api-types: front-end API types up to date"
