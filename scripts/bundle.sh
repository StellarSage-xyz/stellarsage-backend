#!/usr/bin/env bash
# Builds the web app and puts it together with this backend in one deployable directory.
#   scripts/bundle.sh <path to the web app> [output directory, default ./dist-bundle]
# The app is built in a temporary copy, so its own folder is not touched. Deploys nothing.
set -euo pipefail

[ $# -ge 1 ] || { echo "usage: $0 <path to the web app> [output directory]" >&2; exit 2; }
repo="$(cd "$(dirname "$0")/.." && pwd)"
app="$(cd "$1" && pwd)"
out="${2:-$repo/dist-bundle}"
marker=".stellarsage-bundle"

[ -f "$app/package.json" ] || { echo "no package.json in $app" >&2; exit 1; }
if [ -e "$out" ] && [ ! -f "$out/$marker" ]; then
  echo "$out exists and was not made by this script; remove it yourself or choose another directory" >&2
  exit 1
fi

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

echo "building $app"
mkdir "$work/app"
# .env files stay behind: whatever a build reads can end up in public files.
tar -C "$app" --exclude ./node_modules --exclude ./dist --exclude './.env*' --exclude ./.git -cf - . | tar -C "$work/app" -xf -
(cd "$work/app" && npm ci --no-audit --no-fund && npm run build)
[ -f "$work/app/dist/index.html" ] || { echo "the build did not produce dist/index.html" >&2; exit 1; }

# The server's Content-Security-Policy blocks inline scripts, so a page with one would be broken.
if grep -rlEi --include='*.html' '<script([^>]*)>[^<]*[^<[:space:]]' "$work/app/dist"; then
  echo "the pages above contain inline scripts, which the server blocks; move them to files" >&2
  exit 1
fi

mkdir "$work/bundle"
cp -R "$repo/src" "$repo/package.json" "$repo/package-lock.json" "$repo/.env.example" "$repo/LICENSE" "$work/bundle/"
cp -R "$work/app/dist" "$work/bundle/public"
printf 'node_modules/\ndata/\n.env\n' > "$work/bundle/.gitignore"
date -u +%Y-%m-%dT%H:%M:%SZ > "$work/bundle/$marker"

# Replace only what this script makes. A server may run from here: its data/ and .env must survive.
mkdir -p "$out"
for item in src public package.json package-lock.json .env.example LICENSE .gitignore "$marker"; do
  rm -rf "${out:?}/$item"
  mv "$work/bundle/$item" "$out/$item"
done
echo "ready: $out  (cd there, npm ci --omit=dev, npm start)"
