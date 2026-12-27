# Minimal Alpine x86_64 root filesystem with the Docker engine for tinydock.
FROM alpine:3.23 AS build
RUN apk add --no-cache gcc musl-dev linux-headers pkgconf fuse3-dev fuse3-static
COPY tdio.c /src/
RUN gcc -O2 -Wall -static -s -o /tdio /src/tdio.c $(pkg-config --cflags fuse3) -lfuse3

# Alpine's containerd and its shim, static and with containerd.patch: the shim
# starts once per container instead of three times. Both need the patch. A static
# program has no addresses to relocate at each start.
FROM alpine:3.23 AS containerd
RUN apk add --no-cache containerd git go
COPY containerd.patch /
RUN set -e; version=$(containerd --version | cut -d' ' -f3); revision=$(containerd --version | cut -d' ' -f4); \
    git clone -q --depth 1 -b "$version" https://github.com/containerd/containerd /src; cd /src; \
    [ "$(git rev-parse HEAD)" = "$revision" ]; git apply /containerd.patch; \
    v=github.com/containerd/containerd/v2/version; export CGO_ENABLED=0; \
    flags="-s -w -X $v.Version=$version -X $v.Revision=$revision+tinydock"; \
    go build -trimpath -buildmode=exe -o /containerd -ldflags "$flags" ./cmd/containerd; \
    go build -trimpath -buildmode=exe -tags no_grpc -o /containerd-shim-runc-v2 -ldflags "$flags" ./cmd/containerd-shim-runc-v2

# Alpine's crun version, linked statically, as it starts three times per
# container. Alpine has no static json-c.
FROM alpine:3.23 AS crun
RUN apk add --no-cache gcc musl-dev make cmake git pkgconf argp-standalone libcap-dev libcap-static \
        libseccomp-dev libseccomp-static python3 tar zstd linux-headers
ADD https://github.com/containers/crun/releases/download/1.28/crun-1.28.tar.zst /crun.tar.zst
RUN set -e; echo "9a2ee5c53169e166f415bcd7713b03e0ce8ec007a6ec6409aa72a1339881efa0155338c1147dcf39fbce100888f3217cb6bab51f45d5a2656f7eef34dc4d1eef  /crun.tar.zst" | sha512sum -c; \
    git clone -q --depth 1 -b json-c-0.18-20240915 https://github.com/json-c/json-c /json-c; \
    [ "$(git -C /json-c rev-parse HEAD)" = 41a55cfcedb54d9c1874f2f0eb07b504091d7e37 ]; \
    cmake -S /json-c -B /json-c/build -DBUILD_SHARED_LIBS=OFF -DCMAKE_BUILD_TYPE=Release -DDISABLE_EXTRA_LIBS=ON \
        -DBUILD_TESTING=OFF -DBUILD_APPS=OFF -DCMAKE_INSTALL_PREFIX=/usr -DCMAKE_INSTALL_LIBDIR=lib >/dev/null; \
    make -C /json-c/build -j"$(nproc)" install >/dev/null; \
    mkdir /src; tar --zstd -xf /crun.tar.zst -C /src --strip-components=1; cd /src; \
    ./configure --prefix=/usr --disable-systemd CFLAGS="-O2 -fno-pie" LDFLAGS="-static -no-pie" >/dev/null; \
    make -j"$(nproc)" LDFLAGS="-all-static -no-pie" >/dev/null; install -m 755 -s crun /crun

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
        curl \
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
# The same versions as Alpine's: the build cache could hold others.
RUN containerd --version > /versions && crun --version | head -1 >> /versions
COPY --from=containerd /containerd /containerd-shim-runc-v2 /usr/bin/
COPY --from=crun /crun /usr/bin/crun
RUN set -e; [ "$(containerd --version)" = "$(head -1 /versions)+tinydock" ]; \
    [ "$(crun --version | head -1)" = "$(tail -1 /versions)" ]; crun --version | grep -q SECCOMP; \
    containerd-shim-runc-v2 -v | grep -qF "$(containerd --version | cut -d' ' -f4)"; rm /versions
COPY --from=dockerd /dockerd /usr/bin/dockerd
RUN [ "$(dockerd --version | cut -d, -f1)" = "$(docker-proxy --version | cut -d' ' -f5 | sed 's/^/Docker version /')" ]
COPY daemon.json /etc/docker/daemon.json
COPY containerd.toml /etc/containerd/config.toml
COPY motd /etc/motd
COPY profile.sh /etc/profile.d/tinydock.sh
RUN ln -sf /usr/local/sbin/tinydock-init /sbin/init
