#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

VERSION="${VERSION:-}"
if [ -z "$VERSION" ]; then
  TAG="${GITHUB_REF_NAME:-}"
  if [ -z "$TAG" ]; then
    TAG="$(git describe --tags --abbrev=0 2>/dev/null || true)"
  fi
  if [ -z "$TAG" ]; then
    VERSION="1970.1.1.0"
    echo "Version tag not found. Defaulting to $VERSION for local build."
  else
    VERSION="${TAG#v}"
  fi
fi

if ! [[ "$VERSION" =~ ^[0-9]{4}\.[0-9]{1,2}\.[0-9]{1,2}\.[0-9]+$ ]]; then
  echo "Invalid version: $VERSION" >&2
  echo "Use CalVer format YYYY.M.D.N (e.g. 2026.2.15.1)." >&2
  exit 1
fi

YEAR="${VERSION%%.*}"
REST="${VERSION#*.}"
MONTH="${REST%%.*}"
REST="${REST#*.}"
DAY="${REST%%.*}"

if ! [[ "$MONTH" =~ ^([1-9]|1[0-2])$ ]]; then
  echo "Invalid month in version: $MONTH" >&2
  exit 1
fi

if ! [[ "$DAY" =~ ^([1-9]|[12][0-9]|3[01])$ ]]; then
  echo "Invalid day in version: $DAY" >&2
  exit 1
fi

echo "Building version $VERSION"

rm -rf dist
mkdir -p dist/build/mv3 dist/build/mv2

# Assemble MV3 build in dist
cp -R extension/mv3/* dist/build/mv3/
rm -rf dist/build/mv3/shared dist/build/mv3/_locales
cp -R extension/shared dist/build/mv3/
cp -R extension/_locales dist/build/mv3/

# Chromium (Edge/Chrome) only recognizes its 55 extension locales and Partner
# Center creates a store listing language per _locales folder, so prune the
# MV3 package to the Chromium list. The MV2 (Firefox) package keeps every
# locale, including the Firefox-only ones.
CHROMIUM_LOCALES="am ar bg bn ca cs da de el en en_AU en_GB en_US es es_419 et fa fi fil fr gu he hi hr hu id it ja kn ko lt lv ml mr ms nl no pl pt_BR pt_PT ro ru sk sl sr sv sw ta te th tr uk vi zh_CN zh_TW"
for locale_dir in dist/build/mv3/_locales/*/; do
  locale_name="$(basename "$locale_dir")"
  case " $CHROMIUM_LOCALES " in
    *" $locale_name "*) ;;
    *) rm -rf "$locale_dir" ;;
  esac
done

# Assemble MV2 build in dist
cp -R extension/mv2/* dist/build/mv2/
rm -rf dist/build/mv2/shared dist/build/mv2/_locales
cp -R extension/shared dist/build/mv2/
cp -R extension/_locales dist/build/mv2/

perl -0pi -e 's/"version"\s*:\s*"[^"]*"/"version": "'"$VERSION"'"/g' \
  dist/build/mv3/manifest.json \
  dist/build/mv2/manifest.json

(
  cd dist/build/mv3
  zip -r "$ROOT_DIR/dist/ig-story-anonymous-mv3.zip" .
)

(
  cd dist/build/mv2
  zip -r "$ROOT_DIR/dist/ig-story-anonymous-mv2.zip" .
)

echo "Artifacts written to dist/"
