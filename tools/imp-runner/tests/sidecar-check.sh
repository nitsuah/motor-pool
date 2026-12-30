#!/bin/sh
# Starts the real imp-docker service and checks what the imps rely on. Run from
# the repo root on a Docker host; needs POSTGRES_PASSWORD set for compose.
set -eu
project=impcheck
compose() { docker compose -p "$project" -f config/docker-compose.yml --profile imps "$@"; }
trap 'compose logs imp-docker | tail -30; compose rm -sf imp-docker >/dev/null; docker volume rm -f ${project}_imp_work ${project}_imp_docker_rootless >/dev/null; docker network rm ${project}_imp-net >/dev/null 2>&1 || true' EXIT

compose up -d --no-deps imp-docker
# Talk to it the way imp-runner does: over imp-net, by name.
inner() { docker run --rm -i --network ${project}_imp-net -e DOCKER_HOST=tcp://imp-docker:2375 docker:27-cli docker "$@"; }
for _ in $(seq 1 60); do inner info >/dev/null 2>&1 && break; sleep 2; done

container=$(compose ps -q imp-docker)
[ "$(docker inspect -f '{{.HostConfig.Privileged}}' "$container")" = false ]
inner info --format '{{.SecurityOptions}}' | grep -q rootless

# Loaded from the host so the check does not depend on registry access from inside.
docker pull -q alpine:3 >/dev/null
docker save alpine:3 | inner load >/dev/null

# The agent's uid (1000) owns the clone; a container it starts must be able to write it.
docker run --rm -v ${project}_imp_work:/work alpine:3 sh -c 'mkdir -p /work/job && chown 1000:1000 /work/job'
inner run --rm -v /work/job:/app alpine:3 touch /app/written

# Root in a container, with every capability or not, is uid 1000 of the sidecar,
# so it cannot read the sidecar's root-only files, let alone the host's.
map=$(inner run --rm alpine:3 head -1 /proc/self/uid_map | awk '{print $1":"$2":"$3}')
[ "$map" = 0:1000:1 ] || { echo "unexpected uid map: $map" >&2; exit 1; }
strong='--cap-add ALL --security-opt seccomp=unconfined'
inner run --rm $strong -v /:/sidecar alpine:3 ls /sidecar/etc/shadow >/dev/null
# --privileged may not start at all under a rootless daemon; it must not read it either way.
for flags in "$strong" --privileged; do
  if inner run --rm $flags -v /:/sidecar alpine:3 cat /sidecar/etc/shadow >/dev/null 2>&1; then
    echo "a nested container ($flags) could read root-only files" >&2; exit 1
  fi
done

# The runner's own cleanup commands.
inner run -d alpine:3 sleep 300 >/dev/null
inner network create left >/dev/null
inner volume create left >/dev/null
inner rm -f -v $(inner ps -aq) >/dev/null
inner volume prune -af >/dev/null
inner network prune -f >/dev/null
# Assigned one by one so that a failing command stops the script.
containers=$(inner ps -aq)
volumes=$(inner volume ls -q)
networks=$(inner network ls -q -f name=left)
[ -z "$containers$volumes$networks" ]
echo 'imp-docker check passed'
