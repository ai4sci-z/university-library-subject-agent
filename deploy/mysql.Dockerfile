# MySQL runtime candidate for the subject-agent deployment.
# The upstream digest is explicit; the OS refresh is intentionally performed
# during a controlled rebuild and the resulting image must be rescanned.
ARG SUBJECT_AGENT_MYSQL_IMAGE=mysql@sha256:7dcddc01f13bab2f15cde676d44d01f61fc9f99fe7785e86196dfc07d358ae2b
FROM ${SUBJECT_AGENT_MYSQL_IMAGE} AS upstream

FROM upstream AS hardened

USER root

# mysql-shell is not used by the database or backup services. The official
# entrypoint does use gosu, so retain its contract with a small wrapper around
# util-linux runuser instead of shipping the vulnerable embedded Go binary.
RUN microdnf upgrade --refresh -y \
  && microdnf install -y util-linux \
  && microdnf remove -y mysql-shell \
  && rm -f /usr/local/bin/gosu \
  && printf '%s\n' \
    '#!/bin/sh' \
    'set -eu' \
    '[ "$#" -ge 2 ] || exit 2' \
    'user="$1"' \
    'shift' \
    'exec /usr/sbin/runuser --user "$user" -- "$@"' \
    > /usr/local/bin/gosu \
  && chmod 0755 /usr/local/bin/gosu \
  && microdnf clean all \
  && rm -rf /var/cache/dnf /var/cache/yum

LABEL org.opencontainers.image.title="subject-agent-mysql" \
  org.opencontainers.image.description="Pinned and refreshed MySQL runtime for subject-agent" \
  org.opencontainers.image.source="mysql@sha256:7dcddc01f13bab2f15cde676d44d01f61fc9f99fe7785e86196dfc07d358ae2b"

# Flatten the final filesystem after removing the old gosu/mysql-shell layer.
# Trivy otherwise retains deleted binaries from lower layers in its gobinary
# inventory. The explicit runtime contract below preserves the upstream
# entrypoint, volumes, ports, and command while making the shipped filesystem
# the exact one that was tested.
FROM scratch
COPY --from=hardened / /
ENV PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
  MYSQL_MAJOR=8.0 \
  MYSQL_VERSION=8.0.46-1.el9
WORKDIR /
VOLUME ["/var/lib/mysql"]
EXPOSE 3306 33060
ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["mysqld"]
LABEL org.opencontainers.image.title="subject-agent-mysql" \
  org.opencontainers.image.description="Flattened pinned and refreshed MySQL runtime for subject-agent" \
  org.opencontainers.image.source="mysql@sha256:7dcddc01f13bab2f15cde676d44d01f61fc9f99fe7785e86196dfc07d358ae2b"
