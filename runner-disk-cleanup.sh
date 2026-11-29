#!/usr/bin/env bash
# ═══════════════════════════════════════════════════════════════════════
# runner-disk-cleanup.sh — clean accumulated runner/bot artifacts that fill
# the self-hosted runner disk across perpetual-loop runs.
# ═══════════════════════════════════════════════════════════════════════
#
# WHY THIS EXISTS (2026-11-29):
#   The MathU bot loop triggers a new workflow run every ~5.5h, forever. On a
#   self-hosted runner the disk PERSISTS across runs (unlike GitHub-hosted
#   ephemeral runners). Two things pile up without bound:
#     1. The GitHub Actions runner's OWN diagnostic logs — it writes one
#        /home/runner/actions-runner/cached/<ver>/_diag/Worker_<ts>.log +
#        Runner_<ts>.log per job and NEVER rotates them. After a few days of
#        the perpetual loop these alone fill the disk, the runner can't write
#        its next log line, and the whole runner crashes:
#          Unhandled exception. System.IO.IOException: No space left on device
#            : '/home/runner/actions-runner/cached/2.338.2/_diag/Worker_*.log'
#     2. /tmp on a self-hosted runner persists, so /tmp/mathu-logs/ (bot logs,
#        Playwright traces, screenshots) + /tmp/.browser-data/ accumulate.
#
#   runner-disk-diagnostics.sh only MONITORS disk (df/du) — it never cleans.
#   This script does the cleaning.
#
# SAFETY:
#   - Designed to run as the FIRST workflow step (before actions/checkout).
#     At that point the current run's _work checkout doesn't exist yet, so
#     everything being deleted is from PREVIOUS runs.
#   - Keeps the CURRENT run's runner _diag logs (deletes only files older
#     than 1 day) so the active Worker_*.log keeps writing.
#   - Every rm/find is guarded with `|| true` + existence checks, so a missing
#     dir (e.g. on a GitHub-hosted ephemeral runner where /home/runner/
#     actions-runner doesn't exist) is a clean no-op.
#   - Never deletes the bot's Turso-synced DB (/tmp/mathu-bot.db) in routine
#     mode — only the emergency path (called by the monitor) touches it.
#   - Never deletes the runner binaries (cached/<ver>/externals, the runner
#     install itself) — only the _diag/*.log files inside cached/<ver>/.
#
# USAGE:
#   bash ./scripts/runner-disk-cleanup.sh            # routine clean (workflow start)
#   bash ./scripts/runner-disk-cleanup.sh --emergency  # aggressive clean (low disk)
# ═══════════════════════════════════════════════════════════════════════
set -u
set -o pipefail

EMERGENCY=0
[[ "${1:-}" == "--emergency" ]] && EMERGENCY=1

TAG="[disk-cleanup]"
echo "$TAG start mode=$([[ $EMERGENCY -eq 1 ]] && echo emergency || echo routine) utc=$(date -u +%FT%TZ 2>/dev/null || printf unknown)"

avail_kb_now() { timeout 10s df -k --output=avail / 2>/dev/null | tail -n1 | tr -d '[:space:]'; }
before=$(avail_kb_now)

# ─── 1. Runner's own diagnostic logs (the #1 culprit) ──────────────────
# The runner writes _diag/Worker_<ts>.log + Runner_<ts>.log per job and never
# cleans them. There's a _diag dir at the runner root AND one inside each
# cached/<version>/. Delete logs older than 1 day (keeps the current run's).
for diag_dir in /home/runner/actions-runner/_diag \
                /home/runner/actions-runner/cached/*/_diag \
                /home/runner/_diag; do
  # shellcheck disable=SC2086
  [ -d "$diag_dir" ] || continue
  # Worker_*.log + Runner_*.log are the per-job diaries; the rest (e.g.
  # listeners_*.log) are smaller but also unbounded — sweep them too.
  find "$diag_dir" -maxdepth 1 -type f -name '*.log' -mtime +1 -delete 2>/dev/null || true
  # In emergency mode, nuke ALL but the single newest Worker_*.log so the
  # active one can keep writing.
  if [[ $EMERGENCY -eq 1 ]]; then
    find "$diag_dir" -maxdepth 1 -type f -name 'Worker_*.log' -mtime +0 -delete 2>/dev/null || true
    find "$diag_dir" -maxdepth 1 -type f -name 'Runner_*.log' -mtime +0 -delete 2>/dev/null || true
  fi
done

# ─── 2. Previous-run bot artifacts in /tmp ──────────────────────────────
# On a self-hosted runner /tmp persists across runs. run-bot.sh recreates
# these dirs (mkdir -p at line 21 + cat > LOG_FILE at line 28), so wiping
# their contents at workflow start is safe + frees whatever the previous
# 5.5h run left behind.
rm -rf /tmp/mathu-logs/* 2>/dev/null || true
rm -rf /tmp/.browser-data/* 2>/dev/null || true
rm -f /tmp/ollama.log 2>/dev/null || true
rm -f /tmp/.X99-lock 2>/dev/null || true
rm -f /tmp/.X11-unix/X99 2>/dev/null || true
# Stray Playwright traces / screenshots outside the standard dirs.
find /tmp -maxdepth 3 -type f \( -name 'trace-*.zip' -o -name 'screenshot-*.png' \) -mtime +0 -delete 2>/dev/null || true

# ─── 3. Package-manager caches (regenerated on demand) ──────────────────
sudo rm -rf /var/lib/apt/lists/* 2>/dev/null || true
rm -rf "${HOME}/.npm/_cacache" 2>/dev/null || true
rm -rf "${HOME}/.cache/pip" 2>/dev/null || true
# Playwright browser cache: keep the chromium the bot needs, drop other
# browsers (firefox/webkit) if setup-node/playwright pulled them.
find "${HOME}/.cache/ms-playwright" -mindepth 1 -maxdepth 1 -type d \
  ! -name 'chromium*' -exec rm -rf {} + 2>/dev/null || true

# ─── 4. Previous-run job temp + cached actions ──────────────────────────
# _work/_temp holds job temp files; _work/_actions holds cached action
# checkouts. Both are safe to prune (the current job recreates what it
# needs). Be conservative in routine mode (older than 7d), aggressive in
# emergency.
if [[ $EMERGENCY -eq 1 ]]; then
  rm -rf /home/runner/_work/_temp/* 2>/dev/null || true
  find /home/runner/_work/_actions -mindepth 2 -maxdepth 2 -type d -mtime +0 -exec rm -rf {} + 2>/dev/null || true
else
  rm -rf /home/runner/_work/_temp/* 2>/dev/null || true
  find /home/runner/_work/_actions -mindepth 2 -maxdepth 2 -type d -mtime +7 -exec rm -rf {} + 2>/dev/null || true
fi

# ─── 5. systemd journal (self-hosted runners accumulate journal logs) ───
sudo journalctl --vacuum-time=2d 2>/dev/null || true

# ─── 6. Emergency-only: the bot's local DB + bloat ──────────────────────
# The local /tmp/mathu-bot.db is a cache — Turso is the source of truth, the
# bot re-creates + syncs it on boot. Only touch it when disk is critical.
if [[ $EMERGENCY -eq 1 ]]; then
  rm -f /tmp/mathu-bot.db /tmp/mathu-bot.db-* 2>/dev/null || true
  # Old Chrome crash dumps.
  rm -rf /tmp/.browser-data/Default/Crashpad/completed/* 2>/dev/null || true
fi

after=$(avail_kb_now)
if [[ "$before" =~ ^[0-9]+$ && "$after" =~ ^[0-9]+$ ]]; then
  freed_mb=$(( (after - before) / 1024 ))
  avail_gb=$(( after / 1048576 ))
  echo "$TAG freed ~${freed_mb}MB — avail now ~${avail_gb}GB (${before}KB → ${after}KB)"
else
  echo "$TAG done (df unavailable)"
fi
exit 0
