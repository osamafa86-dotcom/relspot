#!/usr/bin/env bash
# Installs, updates and rolls back the stack on one server.
#
#   RELSPOT_ENV_FILE=<settings file> RELSPOT_DATA_DIR=<data folder> deploy/relspot.sh <command>
#
# Run it from a clone of the repository: it builds what is checked out there. Any user
# who may use Docker can run it; what lives in the data folder it touches through
# containers only. It never prints the settings file or a value from it.
#
# The whole script is one function, called on its last line: a deploy checks out another
# version of this very file while it runs, and bash reads a script as it goes.
set -uo pipefail

relspot() {
  local kit repo
  kit="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)" || exit 1
  repo="$(dirname "$kit")"
  local env_file="${RELSPOT_ENV_FILE:-}" data="${RELSPOT_DATA_DIR:-}"
  local state="" telegram="" current="" previous="" wait_s="${RELSPOT_SWITCH_TIMEOUT_S:-1800}"

  say() { printf '%s\n' "$*"; }

  usage() {
    cat <<'USAGE'
usage: RELSPOT_ENV_FILE=<settings file> RELSPOT_DATA_DIR=<data folder> deploy/relspot.sh <command>

  install                      the first installation, of the version that is checked out
  deploy [ref]                 build ref (origin/main unless named), check it, back the
                               database up and switch to it; go back if it does not serve
  rollback [--restore-backup]  back to the version before this one; with --restore-backup
                               also to the database as it was before this one was installed
  status                       the versions on record, the containers, the bot's own report, the disk
  doctor [--live]              the readiness check, in the version that serves
  backup                       a checked backup of the database, now
  restore <file>               stop the bot, make <file> the database, start the bot
  start | stop                 bring the version on record up; stop the stack
  logs [service...]            what the containers wrote last
  telegram-logout [--local]    log the bot out of Telegram's cloud (with --local: of the Bot API
                               server beside the bot) before it is moved to the other one

It ends with 0 when done, with 1 when it failed and what served before still does, and
with 2 when it failed and nothing is serving. The last line it prints says which.

Its own settings, all optional, read from its environment:
  RELSPOT_COMPOSE_OVERRIDE     one more compose file, laid over the stack's
  RELSPOT_DOCKER_BUILD_FLAGS   flags for docker build
  RELSPOT_SWITCH_TIMEOUT_S     how long a switch waits for healthy containers (1800)
  RELSPOT_LOG_TAIL             how many lines logs shows (200)
USAGE
  }

  # ------------------------------------------------------------------ how a run ends

  tag_of() { printf '%s' "${1:0:12}"; }

  refuse() {
    say "$*"
    exit 1
  }

  finished() {
    say "done: $*"
    exit 0
  }

  # It failed before anything that runs was touched.
  unchanged() {
    if [ -n "$current" ]; then
      say "failed: nothing was changed, $(tag_of "$current") goes on as it was"
    else
      say "failed: nothing was changed, nothing is installed yet"
    fi
    exit 1
  }

  nothing_serves() {
    say "failed: nothing is serving"
    exit 2
  }

  # ------------------------------------------------------------------ what is on record

  recorded() {
    local value=""
    [ -f "$state/$1" ] && value="$(tr -d '[:space:]' <"$state/$1")"
    case "$value" in
      *[!0-9a-f]*) return 0 ;;
    esac
    [ "${#value}" -eq 40 ] && printf '%s' "$value"
    return 0
  }

  record() { printf '%s\n' "$2" >"$state/$1.new" && mv -f "$state/$1.new" "$state/$1"; }

  forget() { rm -f "$state/$1"; }

  # ------------------------------------------------------------------ git

  checkout() { git -C "$repo" checkout --quiet --detach "$1"; }

  tree_at() { [ "$(git -C "$repo" rev-parse HEAD 2>/dev/null)" = "$1" ] || checkout "$1"; }

  # Puts the working tree back at the version that serves, and ends.
  back_out() {
    [ -n "$current" ] && checkout "$current"
    unchanged
  }

  # ------------------------------------------------------------------ docker

  # The image of Telegram's own server is named after what it is built from.
  tg_tag() { sha256sum "$kit/tg-api/Dockerfile" | cut -c1-12; }

  # compose <build> <arguments>: docker compose on the stack's files as they are checked out.
  compose() {
    local build="$1" files=(-f "$kit/compose.yml")
    shift
    if [ "$telegram" = local ]; then files+=(-f "$kit/compose.local-telegram.yml"); fi
    if [ -n "${RELSPOT_COMPOSE_OVERRIDE:-}" ]; then files+=(-f "$RELSPOT_COMPOSE_OVERRIDE"); fi
    RELSPOT_BUILD="$build" RELSPOT_HOST_DATA="$data" RELSPOT_ENV_FILE="$env_file" \
      RELSPOT_TG_API_TAG="$(tg_tag)" docker compose --env-file "$env_file" "${files[@]}" "$@"
  }

  show() {
    say ""
    compose "$1" ps || true
    say ""
  }

  prerequisites() {
    local tool version major minor
    for tool in docker git flock sha256sum; do
      if ! command -v "$tool" >/dev/null 2>&1; then
        say "$tool is not installed on this server"
        return 1
      fi
    done
    if ! docker version >/dev/null 2>&1; then
      say "Docker does not answer: is it running, and may the user $(id -un) use it?"
      return 1
    fi
    if ! version="$(docker compose version --short 2>/dev/null)"; then
      say "Docker's Compose plugin (docker compose) is not installed"
      return 1
    fi
    version="${version#v}"
    major="${version%%.*}"
    minor="${version#*.}"
    minor="${minor%%.*}"
    case "$major$minor" in
      *[!0-9]* | "")
        say "Docker Compose names a version this script cannot read: $version"
        return 1
        ;;
    esac
    if [ "$major" -lt 2 ] || { [ "$major" -eq 2 ] && [ "$minor" -lt 20 ]; }; then
      say "Docker Compose $version is too old: 2.20 or newer is needed"
      return 1
    fi
  }

  ensure_tg_api() {
    local flags=()
    [ "$telegram" = local ] || return 0
    docker image inspect "relspot-tg-api:$(tg_tag)" >/dev/null 2>&1 && return 0
    read -r -a flags <<<"${RELSPOT_DOCKER_BUILD_FLAGS:-}"
    say "building Telegram's own Bot API server, once for this version of it (it takes a while)"
    docker build ${flags[@]+"${flags[@]}"} -t "relspot-tg-api:$(tg_tag)" "$kit/tg-api"
  }

  build() {
    local tag flags=()
    tag="$(tag_of "$1")"
    read -r -a flags <<<"${RELSPOT_DOCKER_BUILD_FLAGS:-}"
    say "building relspot:$tag"
    docker build ${flags[@]+"${flags[@]}"} -f "$kit/Dockerfile" --build-arg "RELSPOT_BUILD=$tag" \
      -t "relspot:$tag" "$repo" || return 1
    ensure_tg_api
  }

  # The images of a version that served before are normally still there.
  ensure_images() {
    if docker image inspect "relspot:$(tag_of "$1")" >/dev/null 2>&1; then
      ensure_tg_api
    else
      build "$1"
    fi
  }

  # The data folders belong to the user the image runs as. A container hands them over,
  # so that the user who runs this script needs no rights of root for it.
  folders() {
    mkdir -p "$data/bot" "$data/tg-api" || return 1
    docker run --rm --network none --user 0:0 --cap-drop ALL --cap-add CHOWN --cap-add FOWNER \
      -v "$data/bot:/mnt/bot" -v "$data/tg-api:/mnt/tg-api" "relspot:$1" \
      sh -c 'chown 10001:10001 /mnt/bot /mnt/tg-api && chmod 750 /mnt/bot /mnt/tg-api'
  }

  # Ends with 0 when there is a database, with 1 when there is none, with 2 when it could not look.
  has_database() {
    local code=0
    docker run --rm --network none -v "$data/bot:/data:ro" "relspot:$1" test -f /data/relspot.db || code=$?
    case "$code" in
      0 | 1) return "$code" ;;
    esac
    return 2
  }

  # The doctor in the image of <build>, by itself: its own templates and tools, not the
  # renderer that serves now. With Telegram's own server, Telegram is reached through it.
  doctor_before() {
    if [ "$telegram" = local ]; then
      compose "$1" up -d --wait --wait-timeout "$wait_s" tg-api || return 1
    fi
    compose "$1" run --rm --no-deps -T -e RELSPOT_RENDERER_URL= bot node packages/bot/src/doctor.ts
  }

  backup_to() { compose "$1" run --rm --no-deps -T bot node packages/bot/src/backup-now.ts "$2"; }

  # restore_from <build> <file in the container> [folder of the server to show at /restore]
  restore_from() {
    if [ -n "${3:-}" ]; then
      compose "$1" run --rm --no-deps -T -v "$3:/restore:ro" bot node packages/bot/src/restore-now.ts "$2"
    else
      compose "$1" run --rm --no-deps -T bot node packages/bot/src/restore-now.ts "$2"
    fi
  }

  # Brings the stack up as <commit> and asks the bot that runs which build it is.
  switch_to() {
    local tag reported
    tag="$(tag_of "$1")"
    compose "$tag" up -d --wait --wait-timeout "$wait_s" --remove-orphans || return 1
    reported="$(compose "$tag" exec -T bot node packages/bot/src/health.ts --version | tr -d '[:space:]')" ||
      return 1
    case "$reported" in
      *"+$tag") return 0 ;;
    esac
    say "the bot that runs reports version \"$reported\", not build $tag"
    return 1
  }

  # What the containers of a version that failed wrote is gone once they are replaced.
  keep_log() {
    compose "$1" logs --no-color --tail 500 >"$state/failed-$1.log" 2>&1 || true
    say "what the containers of $1 wrote is kept in $state/failed-$1.log"
  }

  # Removes what only versions no longer on record need: their images, and the backups
  # made before they were installed. Only what this script made.
  tidy() {
    local tag marker keep_a keep_b=""
    keep_a="$(tag_of "$current")"
    [ -n "$previous" ] && keep_b="$(tag_of "$previous")"
    docker image ls --format '{{.Tag}}' relspot 2>/dev/null | while read -r tag; do
      case "$tag" in
        *[!0-9a-f]*) continue ;;
      esac
      [ "${#tag}" -eq 12 ] || continue
      if [ "$tag" = "$keep_a" ] || [ "$tag" = "$keep_b" ]; then continue; fi
      docker image rm "relspot:$tag" >/dev/null 2>&1 || true
    done
    for marker in "$state"/pre-deploy-*; do
      [ -e "$marker" ] || continue
      tag="${marker##*/pre-deploy-}"
      if [ "$tag" = "$keep_a" ] || [ "$tag" = "$keep_b" ]; then continue; fi
      if docker run --rm --network none -v "$data/bot:/data" "relspot:$keep_a" \
        rm -f "/data/backups/pre-deploy-$tag.db" >/dev/null 2>&1; then
        rm -f "$marker"
      fi
    done
    return 0
  }

  # After a switch away from <commit> failed: brings <commit> back, and ends. <backup> is
  # the database as <commit> last had it. With "first" it is put in place before <commit>
  # is started; otherwise only if <commit> does not come up on the database as it is.
  # <failed> is the build that did not come up.
  go_back() {
    local commit="$1" backup="$2" order="$3" failed="$4" tag restored=""
    if [ -z "$commit" ]; then
      compose "$failed" stop || true
      forget pending
      show "$failed"
      nothing_serves
    fi
    tag="$(tag_of "$commit")"
    say "going back to $tag"
    if checkout "$commit" && ensure_images "$commit"; then
      if [ "$order" = first ] && [ -n "$backup" ]; then
        if compose "$tag" stop && restore_from "$tag" "$backup"; then
          restored=before
        else
          restored=failed
        fi
      fi
      if [ "$restored" != failed ] && switch_to "$commit"; then
        forget pending
        show "$tag"
        say "failed: the previous version, $tag, is serving"
        exit 1
      fi
      if [ -z "$restored" ] && [ -n "$backup" ]; then
        say "$tag did not come up either: the database goes back to what it was before the switch"
        if compose "$tag" stop && restore_from "$tag" "$backup" && switch_to "$commit"; then
          forget pending
          show "$tag"
          say "failed: the previous version, $tag, is serving, on the database as it was before the switch"
          exit 1
        fi
      fi
    fi
    compose "$tag" stop || true
    forget pending
    show "$tag"
    nothing_serves
  }

  # ------------------------------------------------------------------ the commands

  # deploy <ref> <"fetch" or "">
  deploy() {
    local ref="$1" commit tag from="$current" backup="" has=0
    prerequisites || unchanged
    if [ -n "$2" ]; then
      say "fetching the repository"
      if ! git -C "$repo" fetch --quiet --prune --tags origin; then
        say "the repository's origin could not be fetched"
        unchanged
      fi
    fi
    if ! commit="$(git -C "$repo" rev-parse --verify --quiet "$ref^{commit}")"; then
      say "\"$ref\" names no version of the repository"
      unchanged
    fi
    tag="$(tag_of "$commit")"
    say "deploying $tag"
    if ! checkout "$commit"; then
      say "$tag could not be checked out: is something changed in $repo?"
      unchanged
    fi
    if ! build "$commit"; then
      say "the image of $tag could not be built"
      back_out
    fi
    if ! folders "$tag"; then
      say "the data folders in $data could not be prepared"
      back_out
    fi
    if ! doctor_before "$tag"; then
      say "$tag is not ready to serve here: the lines above say why"
      back_out
    fi
    if [ "$commit" = "$from" ]; then
      # The version that serves already. Its database is not changed by this, and the
      # backup from before it was first installed stays the way back from it: made again
      # now, it would hold the database as this version left it.
      if [ -e "$state/pre-deploy-$tag" ]; then
        say "$tag serves already: the backup from before it is kept, backups/pre-deploy-$tag.db in the data folder"
      else
        say "$tag serves already: no backup is made"
      fi
    else
      has_database "$tag" || has=$?
      case "$has" in
        0)
          backup="/data/backups/pre-deploy-$tag.db"
          if ! backup_to "$tag" "$backup"; then
            say "the database could not be backed up"
            back_out
          fi
          : >"$state/pre-deploy-$tag"
          say "the database as it is now: backups/pre-deploy-$tag.db in the data folder"
          ;;
        1)
          rm -f "$state/pre-deploy-$tag"
          say "there is no database yet: nothing to back up"
          ;;
        *)
          say "the data folder $data/bot could not be looked into"
          back_out
          ;;
      esac
    fi

    record pending "$commit"
    show "$tag"
    if switch_to "$commit"; then
      if [ "$commit" != "$from" ]; then
        [ -n "$from" ] && record previous "$from" && previous="$from"
        record current "$commit"
        current="$commit"
      fi
      forget pending
      tidy
      show "$tag"
      finished "$tag is serving"
    fi
    say "$tag did not come up"
    keep_log "$tag"
    go_back "$from" "$backup" if-needed "$tag"
  }

  rollback() {
    local restore="" from="$current" to="$previous" from_tag to_tag undo="" has=0
    case "${1:-}" in
      "") ;;
      --restore-backup) restore=yes ;;
      *) refuse "usage: relspot.sh rollback [--restore-backup]" ;;
    esac
    [ -n "$from" ] || refuse "nothing is installed yet"
    if [ -z "$to" ]; then
      say "no previous version is on record"
      unchanged
    fi
    from_tag="$(tag_of "$from")"
    to_tag="$(tag_of "$to")"
    if [ -n "$restore" ] && [ ! -e "$state/pre-deploy-$from_tag" ]; then
      say "there is no backup from before $from_tag was installed (backups/pre-deploy-$from_tag.db)"
      unchanged
    fi
    say "going back from $from_tag to $to_tag"
    if ! { checkout "$to" && ensure_images "$to"; }; then
      say "$to_tag could not be made ready"
      back_out
    fi

    if [ -n "$restore" ]; then
      # The database goes back with the code. What was written since is kept in a backup
      # of its own, and that backup is the way back if the older version does not serve.
      undo="/data/backups/pre-rollback-$from_tag.db"
      show "$to_tag"
      if ! compose "$to_tag" stop; then
        say "the stack could not be stopped"
        back_out
      fi
      record pending "$to"
      if ! backup_to "$to_tag" "$undo" ||
        ! restore_from "$to_tag" "/data/backups/pre-deploy-$from_tag.db"; then
        say "the database could not be put back as it was before $from_tag: it is as it was"
        go_back "$from" "" if-needed "$to_tag"
      fi
      say "what was written since $from_tag was installed is kept in backups/pre-rollback-$from_tag.db"
    else
      if ! doctor_before "$to_tag"; then
        say "$to_tag is not ready to serve here: the lines above say why"
        if [ -e "$state/pre-deploy-$from_tag" ]; then
          say "if the reason is a database newer than $to_tag knows: relspot.sh rollback --restore-backup"
          say "goes back to the database as it was before $from_tag, and keeps what was written since"
        fi
        back_out
      fi
      has_database "$to_tag" || has=$?
      if [ "$has" -eq 0 ] && ! backup_to "$to_tag" "/data/backups/pre-rollback-$from_tag.db"; then
        say "the database could not be backed up"
        back_out
      fi
      record pending "$to"
      show "$to_tag"
    fi

    if switch_to "$to"; then
      record current "$to"
      record previous "$from"
      current="$to"
      previous="$from"
      forget pending
      tidy
      show "$to_tag"
      finished "$to_tag is serving"
    fi
    say "$to_tag did not come up"
    keep_log "$to_tag"
    if [ -n "$restore" ]; then
      go_back "$from" "$undo" first "$to_tag"
    else
      go_back "$from" "" if-needed "$to_tag"
    fi
  }

  status() {
    local tag
    if [ -z "$current" ]; then
      say "nothing is installed yet"
      exit 0
    fi
    tag="$(tag_of "$current")"
    say "current   $tag  ($current)"
    if [ -n "$previous" ]; then
      say "previous  $(tag_of "$previous")  ($previous)"
    else
      say "previous  none"
    fi
    if [ -n "$(recorded pending)" ]; then
      say "a run did not finish switching to $(tag_of "$(recorded pending)"): deploy it again, or start $tag"
    fi
    show "$tag"
    compose "$tag" exec -T bot node packages/bot/src/health.ts --status || say "the bot is not running"
    say ""
    df -h "$data"
    exit 0
  }

  doctor() {
    case "${1:-}" in
      "" | --live) ;;
      *) refuse "usage: relspot.sh doctor [--live]" ;;
    esac
    [ -n "$current" ] || refuse "nothing is installed yet: relspot.sh install checks before it installs"
    compose "$(tag_of "$current")" run --rm --no-deps -T bot node packages/bot/src/doctor.ts "$@"
    exit $?
  }

  backup() {
    local name
    [ -n "$current" ] || refuse "nothing is installed yet"
    name="manual-$(date -u +%Y%m%dT%H%M%SZ).db"
    if ! backup_to "$(tag_of "$current")" "/data/backups/$name"; then
      say "the backup could not be made"
      unchanged
    fi
    finished "the backup is backups/$name in the data folder"
  }

  restore() {
    local file="${1:-}" inside="" folder="" tag
    [ -n "$file" ] || refuse "usage: relspot.sh restore <file>"
    [ -n "$current" ] || refuse "nothing is installed yet"
    tag="$(tag_of "$current")"
    case "$file" in
      "$data/bot/"*) inside="/data/${file#"$data/bot/"}" ;;
      /*)
        [ -f "$file" ] || refuse "there is no file $file"
        folder="$(dirname "$file")"
        inside="/restore/$(basename "$file")"
        ;;
      *) refuse "name the backup by its whole path: a file under $data/bot, or anywhere else on this server" ;;
    esac
    if ! tree_at "$current"; then
      say "$tag could not be checked out"
      unchanged
    fi
    show "$tag"
    if ! compose "$tag" stop bot; then
      say "the bot could not be stopped"
      unchanged
    fi
    if ! restore_from "$tag" "$inside" "$folder"; then
      say "the file was not taken: the database is as it was"
      if switch_to "$current"; then
        show "$tag"
        unchanged
      fi
      show "$tag"
      nothing_serves
    fi
    if switch_to "$current"; then
      show "$tag"
      finished "$tag is serving"
    fi
    say "$tag did not come up on that database. The one it replaced is kept beside it in"
    say "the data folder, as relspot.db.replaced-<time>: restore that file the same way"
    compose "$tag" stop || true
    show "$tag"
    nothing_serves
  }

  start() {
    local tag
    [ -n "$current" ] || refuse "nothing is installed yet: relspot.sh install does that"
    tag="$(tag_of "$current")"
    if ! { tree_at "$current" && ensure_images "$current"; }; then
      say "$tag could not be made ready"
      unchanged
    fi
    if switch_to "$current"; then
      forget pending
      show "$tag"
      finished "$tag is serving"
    fi
    say "$tag did not come up: relspot.sh logs shows what its containers wrote"
    show "$tag"
    nothing_serves
  }

  stop() {
    local tag
    [ -n "$current" ] || refuse "nothing is installed yet"
    tag="$(tag_of "$current")"
    if ! compose "$tag" stop; then
      say "the stack could not be stopped"
      show "$tag"
      exit 1
    fi
    show "$tag"
    finished "the stack is stopped"
  }

  logs() {
    [ -n "$current" ] || refuse "nothing is installed yet"
    compose "$(tag_of "$current")" logs --tail "${RELSPOT_LOG_TAIL:-200}" "$@"
    exit $?
  }

  telegram_logout() {
    local tag where=()
    case "${1:-}" in
      "") ;;
      --local) where=(--local) ;;
      *) refuse "usage: relspot.sh telegram-logout [--local]" ;;
    esac
    [ -n "$current" ] || refuse "nothing is installed yet"
    tag="$(tag_of "$current")"
    # A bot that is asking Telegram for messages cannot be logged out from under itself.
    if ! compose "$tag" stop bot; then
      say "the bot could not be stopped"
      unchanged
    fi
    if ! compose "$tag" run --rm --no-deps -T bot node packages/bot/src/logout.ts ${where[@]+"${where[@]}"}; then
      say "the bot was not logged out, and is stopped: relspot.sh start brings it back"
      nothing_serves
    fi
    if [ "${#where[@]}" -eq 0 ]; then
      say "next: set RELSPOT_TELEGRAM_SERVER=local, TELEGRAM_API_ID and TELEGRAM_API_HASH in the"
      say "settings file, then relspot.sh start"
    else
      say "next: set RELSPOT_TELEGRAM_SERVER=cloud in the settings file, then relspot.sh start"
    fi
    finished "the bot is logged out, and stopped until it is started"
  }

  # ------------------------------------------------------------------ the run

  local command="${1:-help}"
  [ $# -gt 0 ] && shift
  case "$command" in
    help | -h | --help)
      usage
      exit 0
      ;;
    install | deploy | rollback | status | doctor | backup | restore | start | stop | logs | telegram-logout) ;;
    *)
      say "\"$command\" is not a command of relspot.sh"
      say ""
      usage
      exit 1
      ;;
  esac

  if [ -z "$env_file" ] || [ -z "$data" ]; then
    refuse "RELSPOT_ENV_FILE (the settings file) and RELSPOT_DATA_DIR (the data folder) must both be set"
  fi
  case "$env_file" in
    /*) ;;
    *) refuse "RELSPOT_ENV_FILE must be an absolute path" ;;
  esac
  case "$data" in
    /*) ;;
    *) refuse "RELSPOT_DATA_DIR must be an absolute path" ;;
  esac
  [ -f "$env_file" ] ||
    refuse "there is no settings file at $env_file: copy deploy/env.example there and fill it in"
  [ -r "$env_file" ] || refuse "the settings file $env_file cannot be read by the user $(id -un)"
  local mode
  mode="$(stat -c '%a' "$env_file")" || refuse "the settings file $env_file cannot be looked at"
  if [ $((8#$mode & 8#77)) -ne 0 ]; then
    refuse "the settings file can be read by others than its owner (mode $mode). Close it: chmod 600 $env_file"
  fi
  telegram="$(sed -n 's/^[[:space:]]*RELSPOT_TELEGRAM_SERVER[[:space:]]*=//p' "$env_file" |
    tail -n 1 | tr -d "\"'[:space:]")"
  case "${telegram:=cloud}" in
    cloud | local) ;;
    *) refuse "RELSPOT_TELEGRAM_SERVER in the settings file must be cloud or local" ;;
  esac
  if [ -n "${RELSPOT_COMPOSE_OVERRIDE:-}" ] && [ ! -f "$RELSPOT_COMPOSE_OVERRIDE" ]; then
    refuse "RELSPOT_COMPOSE_OVERRIDE names no file: $RELSPOT_COMPOSE_OVERRIDE"
  fi
  case "$wait_s" in
    *[!0-9]* | "") refuse "RELSPOT_SWITCH_TIMEOUT_S must be a number of seconds" ;;
  esac

  umask 077
  state="$data/deploy"
  mkdir -p "$state" 2>/dev/null || refuse "the data folder $data cannot be written by the user $(id -un)"
  current="$(recorded current)"
  previous="$(recorded previous)"

  # One run at a time changes things. Looking does not wait for it.
  case "$command" in
    status | doctor | logs) ;;
    *)
      exec 9>"$state/lock" || refuse "the data folder $data cannot be written by the user $(id -un)"
      flock -n 9 || refuse "another run of relspot.sh is under way on this data folder: nothing was done"
      trap 'say "interrupted: relspot.sh status shows what runs now"; exit 130' INT TERM
      ;;
  esac

  case "$command" in
    install) deploy HEAD "" ;;
    deploy) deploy "${1:-origin/main}" fetch ;;
    rollback) rollback "$@" ;;
    status) status ;;
    doctor) doctor "$@" ;;
    backup) backup ;;
    restore) restore "$@" ;;
    start) start ;;
    stop) stop ;;
    logs) logs "$@" ;;
    telegram-logout) telegram_logout "$@" ;;
  esac
}

relspot "$@"
