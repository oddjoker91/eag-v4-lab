#!/usr/bin/env bash
# Bootstrap digest-engine + digest-state (private repos). Requires: gh (logged in), git, python 3.12+.
# Run from the engine/ folder:  bash bootstrap/bootstrap.sh
set -euo pipefail

ENGINE_NAME="${ENGINE_NAME:-digest-engine}"
STATE_NAME="${STATE_NAME:-digest-state}"
HERE="$(cd "$(dirname "$0")/.." && pwd)"
TEMPLATE="$HERE/state-template"
[ -d "$TEMPLATE" ] || TEMPLATE="$HERE/../state-template"
PY="${PYTHON:-python3}"

gh auth status >/dev/null
OWNER="$(gh api user -q .login)"
echo "Owner: $OWNER"

read -rsp "Passphrase (min 12 chars, you'll type it in the extension too): " PASS; echo
read -rsp "Repeat passphrase: " PASS2; echo
[ "$PASS" = "$PASS2" ] || { echo "Passphrases differ"; exit 1; }
read -rp  "Timezone [Asia/Kolkata]: " TZV; TZV="${TZV:-Asia/Kolkata}"

gh repo view "$OWNER/$ENGINE_NAME" >/dev/null 2>&1 || gh repo create "$OWNER/$ENGINE_NAME" --private -d "Personal digest engine"
gh repo view "$OWNER/$STATE_NAME"  >/dev/null 2>&1 || gh repo create "$OWNER/$STATE_NAME"  --private -d "Personal digest state (encrypted)"

WORK="$(mktemp -d)"; trap 'rm -rf "$WORK"' EXIT

# state repo
mkdir -p "$WORK/state" && cp -R "$TEMPLATE/." "$WORK/state/"
( cd "$HERE" && printf '%s\n' "$PASS" | "$PY" -m digest_engine init-state --dir "$WORK/state" --passphrase-stdin )
( cd "$WORK/state" && git init -q -b main && git add -A && git commit -qm "init digest-state" \
  && git remote add origin "https://github.com/$OWNER/$STATE_NAME.git" && git push -q -u origin main )

# engine repo
mkdir -p "$WORK/engine"
( cd "$HERE" && tar --exclude=.git --exclude=node_modules --exclude=pairing-code.txt --exclude=.venv --exclude=__pycache__ --exclude='*.db' --exclude=local-state -cf - . ) | tar -xf - -C "$WORK/engine"
( cd "$WORK/engine" && git init -q -b main && git add -A && git commit -qm "init digest-engine" \
  && git remote add origin "https://github.com/$OWNER/$ENGINE_NAME.git" && git push -q -u origin main )

cat <<EOF

Create two fine-grained tokens at https://github.com/settings/personal-access-tokens/new :
  1) STATE_TOKEN: repo $STATE_NAME only, Contents: Read and write.  (Engine uses it.)
  2) ENGINE_DISPATCH_TOKEN: repo $ENGINE_NAME only, Contents: Read and write.  (Relay uses it to dispatch.)
A third token for the extension (repo $STATE_NAME, Contents: Read and write) is entered in the extension only.
EOF
read -rsp "Paste STATE_TOKEN: " STATE_TOKEN; echo
read -rsp "Paste ENGINE_DISPATCH_TOKEN: " DISPATCH; echo

E="$OWNER/$ENGINE_NAME"; S="$OWNER/$STATE_NAME"
printf '%s' "$STATE_TOKEN" | gh secret set STATE_TOKEN -R "$E"
printf '%s' "$PASS"        | gh secret set DIGEST_PASSPHRASE -R "$E"
gh variable set STATE_REPO   -R "$E" -b "$S"
gh variable set TZ           -R "$E" -b "$TZV"
printf '%s' "$DISPATCH" | gh secret set ENGINE_DISPATCH_TOKEN -R "$S"
gh variable set ENGINE_REPO -R "$S" -b "$E"
unset PASS PASS2 STATE_TOKEN DISPATCH

echo
echo "Done. See the README to set up optional AI summaries on $E."
echo "Pairing code (paste into the extension):"
( cd "$HERE" && "$PY" -m digest_engine pairing-code "$OWNER" "$STATE_NAME" "$ENGINE_NAME" )
