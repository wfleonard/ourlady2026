#!/bin/bash
# ──────────────────────────────────────────────────────────────
# Pull, rebuild, restart, re-seed the catalog.
#
# This lives in the repo on purpose. /usr/local/bin/pm-update is a thin
# wrapper that execs this file, so changes to the deploy steps arrive with
# a git pull like everything else. Before that split, the helper on the
# server was written once at provisioning time and silently went stale:
# the catalog re-seed added in 92bc993 never ran on production, so product
# descriptions stayed frozen at whatever the database was first seeded with.
# ──────────────────────────────────────────────────────────────
set -euo pipefail
cd /opt/primos-store

# git pull replaces this file, but bash keeps running the copy it already
# opened, so a step added in the same push would be skipped until the next
# deploy (that's how the mailer templates were missed on 2026-09-30). After
# pulling, re-run the fresh copy; the flag stops it from pulling again.
if [ -z "${PM_UPDATE_PULLED:-}" ]; then
  echo "▶ Pulling latest from git..."
  # Remembered so the IndexNow step can tell whether the site changed.
  export PM_UPDATE_FROM="$(git rev-parse HEAD)"
  git pull origin main
  PM_UPDATE_PULLED=1 exec /opt/primos-store/scripts/pm-update.sh "$@"
fi

echo "▶ Building app image..."
docker compose build

echo "▶ Restarting containers..."
docker compose up -d

echo "▶ Waiting for postgres..."
for i in {1..30}; do
  if docker compose exec -T postgres pg_isready -U primos -d primos_store >/dev/null 2>&1; then
    break
  fi
  if [ "$i" -eq 30 ]; then
    echo "✗ postgres did not become ready; catalog NOT seeded" >&2
    exit 1
  fi
  sleep 1
done

echo "▶ Re-applying catalog seed (upserts products, soft-deletes removed)..."
# ON_ERROR_STOP so a broken seed fails loudly instead of leaving the catalog
# half-applied, and the row count is echoed so a no-op is visible.
docker compose exec -T postgres psql -v ON_ERROR_STOP=1 -U primos -d primos_store < db/init.sql
docker compose exec -T postgres psql -U primos -d primos_store -tAc \
  "SELECT count(*) || ' active products' FROM products WHERE active;"

echo "▶ Adding any new mailer templates (never overwrites ones edited in /admin/mailer)..."
docker compose exec -T postgres psql -v ON_ERROR_STOP=1 -q -U primos -d primos_store < db/mailer-seed.sql
docker compose exec -T postgres psql -U primos -d primos_store -tAc \
  "SELECT count(*) || ' mailer templates' FROM mail_templates;"

echo "▶ Telling IndexNow (Bing and others) what changed..."
# Only when this pull changed the site itself, and never fatal: a deploy
# that worked shouldn't report failure because a search engine API didn't.
# The host has no Node, so the script runs in the node image the app build
# already pulled. It checks every URL returns 200, so wait for the app first.
if [ -n "${PM_UPDATE_FROM:-}" ] && git diff --quiet "$PM_UPDATE_FROM" HEAD -- app db; then
  echo "  no site changes in this pull; skipped"
else
  for i in {1..60}; do
    curl -fsS -o /dev/null https://primosmaternos.com/ 2>/dev/null && break
    sleep 2
  done
  docker run --rm -v /opt/primos-store:/repo:ro -w /repo node:20-alpine \
    node scripts/indexnow.mjs --all \
    || echo "⚠ IndexNow submission failed; run it again later: node scripts/indexnow.mjs --all" >&2
fi

echo "✓ Updated, restarted, catalog synced"
