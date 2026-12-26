# Minimal Alpine x86_64 root filesystem with the Docker engine for tinydock.
FROM alpine:3.23 AS build
RUN apk add --no-cache gcc musl-dev linux-headers pkgconf fuse3-dev fuse3-static
COPY tdio.c /src/
RUN gcc -O2 -Wall -static -s -o /tdio /src/tdio.c $(pkg-config --cflags fuse3) -lfuse3

# Alpine's containerd shim, static and with shim.patch: containers start about
# 13% faster. A static program has no addresses to relocate at each start.
FROM alpine:3.23 AS shim
RUN apk add --no-cache containerd git go
COPY shim.patch /
RUN set -e; version=$(containerd --version | cut -d' ' -f3); revision=$(containerd --version | cut -d' ' -f4); \
    git clone -q --depth 1 -b "$version" https://github.com/containerd/containerd /src; cd /src; \
    [ "$(git rev-parse HEAD)" = "$revision" ]; git apply /shim.patch; \
    v=github.com/containerd/containerd/v2/version; \
    CGO_ENABLED=0 go build -trimpath -buildmode=exe -tags no_grpc -o /containerd-shim-runc-v2 \
        -ldflags "-s -w -X $v.Version=$version -X $v.Revision=$revision+tinydock" ./cmd/containerd-shim-runc-v2

# Alpine's Docker daemon, built the same way but with dockerd.patch.
FROM alpine:3.23 AS dockerd
RUN apk add --no-cache docker-engine bash coreutils git go libseccomp-dev libtool linux-headers musl-dev gcc nftables-dev pkgconf
COPY dockerd.patch /
RUN set -e; version=$(docker-proxy --version | cut -d' ' -f5); revision=$(docker-proxy --version | cut -d' ' -f3 | tr -d ')'); \
    git clone -q --depth 1 -b "docker-v$version" https://github.com/moby/moby /src; cd /src; \
    case "$(git rev-parse HEAD)" in "$revision"*) ;; *) echo "wrong Docker source for $version $revision"; exit 1 ;; esac; \
    git apply /dockerd.patch; \
    VERSION="$version" DOCKER_GITCOMMIT="$(git rev-parse HEAD)" DOCKER_BUILDTAGS=seccomp hack/make.sh dynbinary; \
    install -m 755 -s "$(readlink -f bundles/dynbinary-daemon/dockerd)" /dockerd

FROM alpine:3.23

RUN apk add --no-cache \
        docker-engine \
        docker-cli \
        containerd \
        runc \
        crun \
        iptables \
        ip6tables \
        nftables \
        iproute2 \
        ca-certificates \
        e2fsprogs \
        e2fsprogs-extra \
        pigz \
        procps \
        strace \
        tcpdump \
    && rm -rf /var/cache/apk/* /usr/share/man /usr/share/doc

COPY --chmod=755 init /usr/local/sbin/tinydock-init
COPY --chmod=755 td-agent td-shutdown /usr/local/bin/
COPY --from=build /tdio /usr/local/bin/tdio
COPY --from=shim /containerd-shim-runc-v2 /usr/bin/containerd-shim-runc-v2
# The build cache could hold another version for the shim than for the rest.
RUN containerd-shim-runc-v2 -v | grep -qF "$(containerd --version | cut -d' ' -f4)+tinydock"
COPY --from=dockerd /dockerd /usr/bin/dockerd
RUN [ "$(dockerd --version | cut -d, -f1)" = "$(docker-proxy --version | cut -d' ' -f5 | sed 's/^/Docker version /')" ]
COPY daemon.json /etc/docker/daemon.json
COPY containerd.toml /etc/containerd/config.toml
COPY motd /etc/motd
COPY profile.sh /etc/profile.d/tinydock.sh
RUN ln -sf /usr/local/sbin/tinydock-init /sbin/init
