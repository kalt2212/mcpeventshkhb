#!/usr/bin/env sh
# One-command check on a development machine: starts a real Homebridge with
# simulated accessories and drives the server end to end (no real home needed).
set -e
cd "$(dirname "$0")/.."
npm ci
npm run test:integration
