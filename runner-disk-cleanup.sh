#!/usr/bin/env bash
# Aggregate-only, best-effort runner disk diagnostics. Never print paths,
# contents, command stderr, environment variables, or arbitrary command output.
set -u
set -o pipefail

report() {
  printf '\n[runner-disk] UTC %s\n' "$(date -u +%FT%TZ 2>/dev/null || printf unknown)"
  local label location size values
  for label in root tmp; do
    case "$label" in root) location=/ ;; tmp) location=/tmp ;; esac
    # GNU df --output omits device and mount names; accept only numeric fields.
    values=$(timeout 10s df -k --output=size,used,avail,pcent -- "$location" 2>/dev/null | tail -n 1) || values=''
    if [[ "$values" =~ ^[[:space:]]*[0-9]+[[:space:]]+[0-9]+[[:space:]]+[0-9]+[[:space:]]+[0-9]+%[[:space:]]*$ ]]; then
      printf '[runner-disk] %s blocks-kib total used available percent: %s\n' "$label" "$values"
    else
      printf '[runner-disk] %s blocks unavailable\n' "$label"
    fi
    values=$(timeout 10s df --output=itotal,iused,iavail,ipcent -- "$location" 2>/dev/null | tail -n 1) || values=''
    if [[ "$values" =~ ^[[:space:]]*[0-9]+[[:space:]]+[0-9]+[[:space:]]+[0-9]+[[:space:]]+[0-9]+%[[:space:]]*$ ]]; then
      printf '[runner-disk] %s inodes total used available percent: %s\n' "$label" "$values"
    else
      printf '[runner-disk] %s inodes unavailable\n' "$label"
    fi
  done
  for label in bot-logs browser-data npm-cache playwright ollama-service-models ollama-user-models workspace; do
    case "$label" in
      bot-logs) location=/tmp/mathu-logs ;;
      browser-data) location=/tmp/.browser-data ;;
      npm-cache) location=/home/runner/.npm ;;
      playwright) location=/home/runner/.cache/ms-playwright ;;
      ollama-service-models) location=/usr/share/ollama/.ollama/models ;;
      ollama-user-models) location=/home/runner/.ollama/models ;;
      workspace) location=${GITHUB_WORKSPACE:-/home/runner/work/Automa-bot/Automa-bot} ;;
    esac
    if [[ -e "$location" ]]; then
      size=$(timeout 10s du -skx -- "$location" 2>/dev/null | cut -f1) || size=''
      if [[ "$size" =~ ^[0-9]+$ ]]; then
        printf '[runner-disk] %s kib %s\n' "$label" "$size"
      else
        printf '[runner-disk] %s unavailable\n' "$label"
      fi
    else
      printf '[runner-disk] %s unavailable\n' "$label"
    fi
  done
}

if [[ "${1:---once}" == --once ]]; then report; exit 0; fi
if [[ "${1:-}" != --monitor ]]; then exit 0; fi

# ─── Emergency disk defense (2026-11-29) ─────────────────────────────────
# The monitor runs alongside the bot for the whole 5.5h run. If avail space
# on / drops below 1GB, trigger runner-disk-cleanup.sh --emergency AND hard-
# truncate the bot stdout log (the most likely within-run growth culprit).
# Without this the runner's own _diag/Worker_*.log can't be written → the
# "No space left on device" runner crash. Best-effort: never let a cleanup
# failure kill the monitor.
emergency_clean_if_low() {
  local avail
  avail=$(timeout 10s df -k --output=avail / 2>/dev/null | tail -n1 | tr -d '[:space:]')
  [[ "$avail" =~ ^[0-9]+$ ]] || return 0
  # 1048576KB == 1GB. Trigger below that.
  if [[ "$avail" -lt 1048576 ]]; then
    printf '\n[runner-disk] LOW DISK: %sKB free on / — emergency cleanup\n' "$avail"
    local script="${GITHUB_WORKSPACE:-/home/runner/work/Automa-bot/Automa-bot}/scripts/runner-disk-cleanup.sh"
    if [[ -f "$script" ]]; then
      bash "$script" --emergency 2>&1 | sed 's/^/[runner-disk] /' || true
    fi
    # Hard-truncate bot-stdout.log to its last 128MB if it's > 256MB.
    local logf="/tmp/mathu-logs/bot-stdout.log"
    if [[ -f "$logf" ]]; then
      local sz
      sz=$(stat -c %s "$logf" 2>/dev/null || echo 0)
      if [[ "$sz" -gt 268435456 ]]; then
        tail -c 134217728 "$logf" > "${logf}.tail" 2>/dev/null \
          && mv "${logf}.tail" "$logf" 2>/dev/null \
          || rm -f "${logf}.tail"
        printf '[runner-disk] truncated bot-stdout.log to last 128MB (was %s bytes)\n' "$sz"
      fi
    fi
  fi
}

child=''
trap '[[ -z "$child" ]] || kill "$child" 2>/dev/null || :; exit 0' TERM INT
while :; do
  report || :
  emergency_clean_if_low || :
  sleep 300 & child=$!
  wait "$child" 2>/dev/null || :
  child=''
done
