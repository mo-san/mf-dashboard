#!/bin/sh
set -eu
cd "$(dirname "$0")"
project="mf-repair-e2e-$$"
compose() {
  docker compose -p "$project" -f compose.yml "$@"
}
trap 'compose down --remove-orphans' EXIT
compose build e2e
if [ "$#" -eq 0 ]; then
  set -- success concurrent lost retry_failure timeout30 mismatch worker_restart
fi
for name in "$@"; do
  compose run --rm -T -e SCENARIO="$name" e2e
done
