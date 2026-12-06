#!/bin/sh
set -eu

echo "[entrypoint] 1/5 Waiting for PostgreSQL..."
node /app/apps/api/dist/scripts/wait-for-db.js

echo "[entrypoint] 2/5 Running database migrations..."
node /app/apps/api/dist/db/migrate.js

echo "[entrypoint] 3/5 Seeding users..."
node /app/apps/api/dist/scripts/seed-users.js

echo "[entrypoint] 4/5 Generating and indexing sample data..."
node /app/apps/api/dist/scripts/seed-sample-data.js

echo "[entrypoint] 5/5 Starting CiteRoad API..."
exec node /app/apps/api/dist/index.js
