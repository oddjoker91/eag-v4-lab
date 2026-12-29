#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

action="${1:-up}"
case "$action" in
    up|status|logs|trace|history) ;;
    *) printf 'Usage: bash bootstrap/deploy-telegram.sh [up|status|logs|trace|history [update_id] [--limit N]]\n' >&2; exit 2 ;;
esac

docker_desktop="/Applications/Docker.app/Contents/Resources"
engine=(docker)
if [[ -x "$docker_desktop/bin/docker" ]]; then
    export PATH="$docker_desktop/bin:$PATH"
    engine=(docker --context desktop-linux)
fi
if ! command -v docker >/dev/null 2>&1 || ! "${engine[@]}" info >/dev/null 2>&1; then
    printf 'Start Docker Desktop and wait until Docker is running, then try again.\n' >&2
    exit 1
fi
if docker compose version >/dev/null 2>&1; then
    compose=("${engine[@]}" compose)
elif [[ -x "$docker_desktop/cli-plugins/docker-compose" ]]; then
    compose=("$docker_desktop/cli-plugins/docker-compose" --context desktop-linux)
else
    printf 'Docker Compose is required.\n' >&2
    exit 1
fi

case "$action" in
    status) "${compose[@]}" ps; exit ;;
    logs) "${compose[@]}" logs --tail=30 telegram; exit ;;
    trace) "${compose[@]}" exec -T telegram sh -c 'if [ -f /var/lib/digest/latest-trace.json ]; then cat /var/lib/digest/latest-trace.json; else printf "No briefing trace yet. Run /digest AVB first.\n"; fi'; exit ;;
    history) shift; "${compose[@]}" exec -T telegram python -m digest_engine.telegram_history "$@"; exit ;;
esac

if [[ ! -f .env.telegram ]]; then
    (umask 077; cp .env.telegram.example .env.telegram)
fi

missing=()
for name in TELEGRAM_BOT_TOKEN TELEGRAM_CHAT_ID STATE_REPO STATE_TOKEN DIGEST_PASSPHRASE; do
    if ! awk -v "key=$name" '
        index($0, key "=") == 1 {
            value = substr($0, length(key) + 2)
            sub(/^[[:space:]]+/, "", value)
            present = (length(value) > 0)
        }
        END {exit !present}
    ' .env.telegram; then
        missing+=("$name")
    fi
done
if (("${#missing[@]}")); then
    printf 'Fill in these fields in %s/.env.telegram:\n' "$PWD" >&2
    printf '  %s\n' "${missing[@]}" >&2
    exit 1
fi

"${compose[@]}" up -d --build --wait --wait-timeout 60 telegram
"${compose[@]}" ps telegram
printf 'Open Telegram and send /groups to verify the reply.\n'
