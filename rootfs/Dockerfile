# Minimal Alpine x86_64 root filesystem with the Docker engine, for JSLinux.
FROM alpine:3.23 AS build
RUN apk add --no-cache gcc musl-dev linux-headers pkgconf fuse3-dev fuse3-static
COPY tdio.c tdwarm.c /src/
RUN gcc -O2 -Wall -static -s -o /tdio /src/tdio.c $(pkg-config --cflags fuse3) -lfuse3
RUN gcc -O2 -Wall -Wextra -static -s -pthread -o /tdwarm /src/tdwarm.c && /tdwarm selftest

FROM alpine:3.23

RUN apk add --no-cache \
        docker-engine \
        docker-cli \
        containerd \
        runc \
        iptables \
        ip6tables \
        nftables \
        iproute2 \
        ca-certificates \
        e2fsprogs \
        e2fsprogs-extra \
        pigz \
        procps \
    && rm -rf /var/cache/apk/* /usr/share/man /usr/share/doc

COPY --chmod=755 init /usr/local/sbin/tinydock-init
COPY --chmod=755 td-agent td-shutdown /usr/local/bin/
COPY --from=build /tdio /tdwarm /usr/local/bin/
COPY daemon.json /etc/docker/daemon.json
COPY containerd.toml /etc/containerd/config.toml
COPY motd /etc/motd
COPY profile.sh /etc/profile.d/tinydock.sh
RUN ln -sf /usr/local/sbin/tinydock-init /sbin/init
