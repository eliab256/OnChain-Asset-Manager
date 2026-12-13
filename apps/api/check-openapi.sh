#!/usr/bin/env bash
# Regenerates apps/api/openapi.json and fails if the result differs from what git has (index, or HEAD for a clean
# index). Used by `npm run check-openapi` and the pre-commit hook, like packages/abi/check-abi.sh.
set -euo pipefail

cd "$(git rev-parse --show-toplevel)"
GENERATED="apps/api/openapi.json"

npm run --silent openapi --workspace @oam/api >/dev/null 2>&1 || {
    echo "check-openapi: generation failed (run 'npm run openapi --workspace @oam/api' to see the error)" >&2
    exit 1
}

if ! git ls-files --error-unmatch "$GENERATED" >/dev/null 2>&1; then
    echo "check-openapi: $GENERATED is not tracked. Run: git add $GENERATED" >&2
    exit 1
fi

if ! git diff --quiet -- "$GENERATED"; then
    echo "check-openapi: $GENERATED changed (routes or schemas of apps/api/src) and is not staged." >&2
    echo "               Review the diff, then: git add $GENERATED" >&2
    git --no-pager diff --stat -- "$GENERATED" >&2
    exit 1
fi

echo "check-openapi: OpenAPI document up to date"
