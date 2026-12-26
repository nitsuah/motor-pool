## [Unreleased]

- Docker: content-gen image now runs as the unprivileged `node` user; if you mount the Docker socket into it, add the socket's group with `group_add` (#432).