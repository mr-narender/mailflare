#!/usr/bin/env bash
# Every test except these six: they expect the paid tiers that this build does not have (src/lib/licenses/service.ts).
set -euo pipefail
skip=(
  "administrative mailbox settings preserve the account license requirement"
  "missing, disabled, private, invalid grants and inactive sharing remain inaccessible"
  "account creation still enforces admin authorization and the Team license"
  "a Pro license creates accounts only while seats remain; Team follows its seat limit; Business and unlimited Pro have no limit"
  "avatar and branding routes reject unreadable forms and preserve the branding entitlement"
  "a free installation \(no Pro or Team license\) is denied"
)
exec node --test "${skip[@]/#/--test-skip-pattern=}" tests/*.test.mjs extensions/*/tests/*.test.mjs
