#!/usr/bin/env bash
# Writes the settings file of an installation, for a run that is handed the secrets in its
# environment and has no editor: a run channel, a CI job.
#
#   RELSPOT_ENV_FILE=<settings file> deploy/settings.sh [NAME=value ...]
#
# A value is handled by bash: none is given to another program as an argument, and none is
# printed. The one value that is a file's content is handed to base64 through a pipe.
set -uo pipefail

# The name a run channel hands a secret over under, and the name it has in the file.
secrets=(
  "RELSPOT_BOT_TOKEN RELSPOT_BOT_TOKEN"
  "RELSPOT_ANTHROPIC_API_KEY ANTHROPIC_API_KEY"
  "RELSPOT_GEMINI_API_KEY GEMINI_API_KEY"
  "RELSPOT_OPENAI_API_KEY OPENAI_API_KEY"
  "RELSPOT_TELEGRAM_API_ID TELEGRAM_API_ID"
  "RELSPOT_TELEGRAM_API_HASH TELEGRAM_API_HASH"
  "RELSPOT_S3_ACCESS_KEY_ID RELSPOT_S3_ACCESS_KEY_ID"
  "RELSPOT_S3_SECRET_ACCESS_KEY RELSPOT_S3_SECRET_ACCESS_KEY"
  "RELSPOT_ELEVENLABS_API_KEY ELEVENLABS_API_KEY"
  "RELSPOT_GOOGLE_DRIVE_KEY GOOGLE_DRIVE_KEY"
)

say() { printf '%s\n' "$*"; }

usage() {
  cat <<'USAGE'
usage: RELSPOT_ENV_FILE=<settings file> deploy/settings.sh [NAME=value ...]

  NAME=value   sets a setting that is not a secret
  NAME=        takes a setting out of the file, a secret too: its default applies again

A secret is never named with a value on the command line. Each one is taken from this
script's environment under the name on the left, and written under the name on the right.
One that is not there, or is empty, stays in the file as it is:

  RELSPOT_BOT_TOKEN             RELSPOT_BOT_TOKEN
  RELSPOT_ANTHROPIC_API_KEY     ANTHROPIC_API_KEY
  RELSPOT_GEMINI_API_KEY        GEMINI_API_KEY
  RELSPOT_OPENAI_API_KEY        OPENAI_API_KEY
  RELSPOT_TELEGRAM_API_ID       TELEGRAM_API_ID
  RELSPOT_TELEGRAM_API_HASH     TELEGRAM_API_HASH
  RELSPOT_S3_ACCESS_KEY_ID      RELSPOT_S3_ACCESS_KEY_ID
  RELSPOT_S3_SECRET_ACCESS_KEY  RELSPOT_S3_SECRET_ACCESS_KEY
  RELSPOT_ELEVENLABS_API_KEY    ELEVENLABS_API_KEY
  RELSPOT_GOOGLE_DRIVE_KEY      GOOGLE_DRIVE_KEY

The file is made if it is not there, and can be read by its owner alone afterwards. Every
other line of it stays as it is. A value may hold letters, digits and _ . , : / @ % + = -
and nothing else: a line with any other character is put in the file by hand. The key file
of a Google service account is taken as it is, and written in base64.

It prints the names it wrote and the secrets the file holds, never a value. It ends with 0
when the file is written, and with 1 when it is as it was.
USAGE
}

tmp=""
trap '[ -z "$tmp" ] || rm -f "$tmp"' EXIT

refuse() {
  say "$*"
  say "failed: the settings file is as it was"
  exit 1
}

# What a line of the file may carry without quotes, for compose and for the shell alike.
writable() { [[ "$1" =~ ^[A-Za-z0-9_.,:/@%+=-]*$ ]]; }

unwritable() {
  refuse "the value of $1 holds a character this script does not write (a space, a quote, \$, # and" \
    "the like): put that line in the file by hand"
}

case "${1:-}" in
  help | -h | --help)
    usage
    exit 0
    ;;
esac

file="${RELSPOT_ENV_FILE:-}"
[ -n "$file" ] || refuse "RELSPOT_ENV_FILE (the settings file) must be set"
case "$file" in
  /*) ;;
  *) refuse "RELSPOT_ENV_FILE must be an absolute path" ;;
esac

# A name that says it holds a secret: one of these as a whole word of the name. A count of
# tokens (RELSPOT_DESIGN_MAX_TOKENS) is no token.
secret_name='(^|_)(TOKEN|KEY|HASH|SECRET|PASSWORD)(_|$)|API_ID'

declare -A want=() seen=() holds=()
order=()
given=()
from_environment=()
taken_out=()

place=0
for argument in "$@"; do
  place=$((place + 1))
  case "$argument" in
    *=*) ;;
    *) refuse "argument $place is not NAME=value" ;;
  esac
  name="${argument%%=*}"
  value="${argument#*=}"
  [[ "$name" =~ ^[A-Z][A-Z0-9_]*$ ]] || refuse "argument $place does not start with the name of a setting"
  if [ -n "$value" ] && [[ "$name" =~ $secret_name ]]; then
    refuse "$name is a secret: it is taken from the environment, never from the command line"
  fi
  writable "$value" || unwritable "$name"
  [ -n "${want[$name]+x}" ] || order+=("$name")
  want[$name]="$value"
  [ -z "$value" ] || given+=("$name")
done

for pair in "${secrets[@]}"; do
  from="${pair%% *}"
  to="${pair##* }"
  value="${!from:-}"
  # A secret pasted into a channel's settings often carries a line end, or blanks around it.
  value="${value#"${value%%[![:space:]]*}"}"
  value="${value%"${value##*[![:space:]]}"}"
  [ -n "$value" ] || continue
  # The JSON of a service account has lines and quotes, which a line of the file cannot carry.
  if [ "$to" = GOOGLE_DRIVE_KEY ] && [ "${value:0:1}" = "{" ]; then
    value="$(printf '%s' "$value" | base64 | while read -r line; do printf '%s' "$line"; done)"
    [ -n "$value" ] || refuse "the value of $from could not be written in base64"
  fi
  writable "$value" || unwritable "$from"
  [ -n "${want[$to]+x}" ] || order+=("$to")
  want[$to]="$value"
  from_environment+=("$to")
done

if [ "${#order[@]}" -eq 0 ]; then
  refuse "there is nothing to write: no setting was named, and no secret is in the environment"
fi
if [ -e "$file" ] && [ ! -f "$file" ]; then
  refuse "$file is not a file"
fi

umask 077
folder="$(dirname "$file")" || refuse "the folder of $file cannot be named"
mkdir -p "$folder" 2>/dev/null || refuse "the folder $folder cannot be made by the user $(id -un)"
tmp="$(mktemp "$file.XXXXXX" 2>/dev/null)" || {
  tmp=""
  refuse "the folder $folder cannot be written by the user $(id -un)"
}

# The file as it is, line by line: a setting that is asked for is written where it stands,
# once; what is left is added at the end.
write() {
  local line name rest
  if [ -f "$file" ]; then
    while IFS= read -r line || [ -n "$line" ]; do
      if [[ "$line" =~ ^[[:space:]]*([A-Z][A-Z0-9_]*)[[:space:]]*=(.*)$ ]]; then
        name="${BASH_REMATCH[1]}"
        rest="${BASH_REMATCH[2]//[[:space:]]/}"
        if [ -n "${want[$name]+x}" ]; then
          if [ -z "${seen[$name]+x}" ]; then
            seen[$name]=1
            if [ -n "${want[$name]}" ]; then
              printf '%s=%s\n' "$name" "${want[$name]}"
              holds[$name]=1
            else
              taken_out+=("$name")
            fi
          fi
          continue
        fi
        [ -z "$rest" ] || holds[$name]=1
      fi
      printf '%s\n' "$line"
    done <"$file"
  fi
  for name in "${order[@]}"; do
    [ -z "${seen[$name]+x}" ] || continue
    seen[$name]=1
    [ -n "${want[$name]}" ] || continue
    printf '%s=%s\n' "$name" "${want[$name]}"
    holds[$name]=1
  done
}

if [ -f "$file" ] && [ ! -r "$file" ]; then
  refuse "the settings file $file cannot be read by the user $(id -un)"
fi
write >"$tmp" || refuse "the settings file could not be written"
chmod 600 "$tmp" || refuse "the settings file could not be closed to others"
mv -f "$tmp" "$file" || refuse "the settings file could not be put in place"
tmp=""

in_file=()
not_in_file=()
for pair in "${secrets[@]}"; do
  to="${pair##* }"
  if [ -n "${holds[$to]+x}" ]; then in_file+=("$to"); else not_in_file+=("$to"); fi
done

[ "${#given[@]}" -eq 0 ] || say "set: ${given[*]}"
[ "${#from_environment[@]}" -eq 0 ] || say "set from the environment: ${from_environment[*]}"
[ "${#taken_out[@]}" -eq 0 ] || say "taken out: ${taken_out[*]}"
[ "${#in_file[@]}" -eq 0 ] || say "secrets in the file: ${in_file[*]}"
[ "${#not_in_file[@]}" -eq 0 ] || say "not in the file: ${not_in_file[*]}"
say "done: the settings file is written"
