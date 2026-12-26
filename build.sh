#!/bin/sh
# Build the tinydock image into ./dist
#
#   ./build.sh            kernel (if missing) + rootfs + cache Bochs
#   ./build.sh kernel     force a kernel rebuild
#   ./build.sh rootfs     only rebuild the root filesystem
#   ./build.sh bundle     pack dist/ into out/tinydock-dist-<version>.tar.zst (release asset)
set -eu
cd "$(dirname "$0")"
TOP=$(pwd)
WEB=$TOP/dist  # output directory
# A long-term version. MongoDB 8 does not start on Linux 6.19.0 to 7.0.13.
KVER=6.18.71
KSUM=d11c81147c62c5e79497a5b21c53e157cc76ffca768b677f52d8433664896536
KSRC=$TOP/kernel/linux-$KVER
what=${1:-all}

mkdir -p "$WEB"

build_kernel() {
    if [ ! -d "$KSRC" ]; then
        echo ">> downloading linux-$KVER"
        archive=$TOP/kernel/linux-$KVER.tar.xz
        [ -f "$archive" ] || curl -fSL -o "$archive" "https://cdn.kernel.org/pub/linux/kernel/v6.x/linux-$KVER.tar.xz"
        echo "$KSUM  $archive" | sha256sum -c - || { rm "$archive"; exit 1; }
        tar xJ -C "$TOP/kernel" -f "$archive"
        rm "$archive"
        patch -s -d "$KSRC" -p1 <"$TOP/kernel/9p-cache.patch"
        patch -s -d "$KSRC" -p1 <"$TOP/kernel/netfs-append.patch"
        patch -s -d "$KSRC" -p1 <"$TOP/kernel/cpuset-up.patch"
    fi
    echo ">> configuring kernel"
    make -C "$KSRC" -s allnoconfig
    "$KSRC/scripts/kconfig/merge_config.sh" -m -O "$KSRC" "$KSRC/.config" "$TOP/kernel/tinydock.config" >/dev/null
    make -C "$KSRC" -s olddefconfig
    echo ">> building kernel"
    make -C "$KSRC" -j"$(nproc)" bzImage >"$TOP/kernel/build.log" 2>&1 ||
        { tail -30 "$TOP/kernel/build.log"; exit 1; }
    cp "$KSRC/arch/x86/boot/bzImage" "$WEB/kernel-tinydock.bin"
    cp "$KSRC/.config" "$TOP/kernel/config-$KVER-tinydock"
}

build_rootfs() {
    echo ">> building rootfs image"
    docker build -q -t tinydock-rootfs "$TOP/rootfs" >/dev/null
    tmp=$(mktemp -d)
    trap 'rm -rf "$tmp"' EXIT
    cid=$(docker create tinydock-rootfs /sbin/init)
    docker export "$cid" >"$tmp/rootfs.tar"
    docker rm "$cid" >/dev/null
    # exact package versions, for the source notice of the release bundle
    docker run --rm --entrypoint apk tinydock-rootfs info -v 2>/dev/null | sort >"$WEB/packages.txt"
    echo ">> converting to TinyEMU 9p layout"
    python3 -I "$TOP/tools/tar2vfsync.py" "$tmp/rootfs.tar" "$WEB/rootfs"
    # The 9p cache settings must match the tdio binary in this image.
    cp "$TOP/rootfs/tinydock.cfg" "$WEB/tinydock.cfg"
}

bundle() {
    version=$(node -p 'require("./package.json").version')
    for f in kernel-tinydock.bin tinydock.cfg rootfs/head packages.txt; do
        [ -e "$WEB/$f" ] || { echo "missing $WEB/$f: build kernel and rootfs first"; exit 1; }
    done
    alpine=$(sed -n 's/^FROM alpine:\([0-9.]*\).*/\1/p' "$TOP/rootfs/Dockerfile" | tail -1)
    cat >"$WEB/NOTICE" <<EOF
tinydock VM image $version

This bundle holds the VM image used by tinydock (https://github.com/obegron/tinydock).
The tinydock code is MIT licensed. The image contains third-party software
under its own licenses, among them the GNU GPL v2 (Linux, BusyBox, e2fsprogs)
and Apache-2.0 (Docker Engine, containerd, runc).

kernel-tinydock.bin
  Linux $KVER, source from
  https://cdn.kernel.org/pub/linux/kernel/v6.x/linux-$KVER.tar.xz
  with the patches in kernel/, built with kernel/config-$KVER-tinydock and build.sh from the v$version tag
  of the tinydock repository.

rootfs/
  Alpine Linux $alpine packages, exact versions in packages.txt, plus the
  tinydock files from rootfs/ in the repository. Package sources:
  https://gitlab.alpinelinux.org/alpine/aports (build recipes) and
  https://distfiles.alpinelinux.org/distfiles/ (upstream source archives).
  containerd and containerd-shim-runc-v2 are built from the containerd source of
  the same version with rootfs/containerd.patch from the tinydock repository, and
  dockerd from the moby source of the same version with rootfs/dockerd.patch.
  crun is built from its unchanged source, linked statically with musl, libcap,
  libseccomp and json-c 0.18.

Written offer: for three years after this release, the maintainer will provide
the complete corresponding source code for the GPL-licensed software in this
image on request, for no more than the cost of distribution. Open an issue at
https://github.com/obegron/tinydock/issues to request it.

Tinydock downloads the emulator, tinydock-bochs, separately
(https://github.com/obegron/tinydock-bochs).
EOF
    mkdir -p "$TOP/out"
    out="$TOP/out/tinydock-dist-$version.tar.zst"
    (cd "$WEB" && tar --format=ustar --owner=0 --group=0 --numeric-owner --sort=name \
        -cf - kernel-tinydock.bin tinydock.cfg rootfs packages.txt NOTICE) | zstd -q -19 -T0 -f -o "$out"
    (cd "$TOP/out" && sha256sum "$(basename "$out")" >"$(basename "$out").sha256")
    cp "$WEB/NOTICE" "$TOP/out/NOTICE.txt"
    echo ">> $out ($(du -h "$out" | cut -f1))"
}

fetch_emulator() {
    node --input-type=module -e '
        import { resolveBochs } from "./lib/dist.mjs";
        await resolveBochs({ say: console.log });
    '
}

case $what in
    kernel) build_kernel ;;
    rootfs) build_rootfs ;;
    bundle) bundle ;;
    all)
        [ -s "$WEB/kernel-tinydock.bin" ] || build_kernel
        build_rootfs
        fetch_emulator
        ;;
    *) echo "usage: $0 [all|kernel|rootfs|bundle]"; exit 1 ;;
esac
echo ">> done: node bin/tinydock.mjs --disk ~/.tinydock/data.img"
