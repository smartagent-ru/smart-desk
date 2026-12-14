#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"

node --input-type=module -e '
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 22 || (major === 22 && minor < 18)) {
    console.error("Node.js >=22.18 is required");
    process.exit(1);
  }
  await import("node:sqlite");
' >/dev/null

node_options=()
if [[ -f .env ]]; then
  node_options+=(--env-file=.env)
fi

case "${1:-start}" in
  build)
    exec npm run build
    ;;
  doctor)
    exec node "${node_options[@]}" --import tsx src/server/doctor.ts
    ;;
  start)
    if [[ ! -r dist/server/index.js || ! -r dist/public/index.html ]]; then
      printf '%s\n' 'Build first with ./start.sh build' >&2
      exit 1
    fi
    node "${node_options[@]}" dist/server/doctor.js
    # Keep glibc from retaining scrypt's temporary allocation and per-core arenas on multi-core hosts,
    # and keep V8's young generation compact so RSS stays under the 100 MB budget on large-RAM hosts.
    MALLOC_ARENA_MAX="${MALLOC_ARENA_MAX:-2}" MALLOC_MMAP_THRESHOLD_="${MALLOC_MMAP_THRESHOLD_:-131072}" exec node "${node_options[@]}" --max-semi-space-size=4 dist/server/index.js
    ;;
  *)
    printf '%s\n' 'Usage: ./start.sh build|doctor|start' >&2
    exit 2
    ;;
esac
