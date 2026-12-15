#!/bin/sh
# Build the tinydock image into ./dist
#
#   ./build.sh            kernel (if missing) + rootfs + emulator files
#   ./build.sh kernel     force a kernel rebuild
#   ./build.sh rootfs     only rebuild the root filesystem
set -eu
cd "$(dirname "$0")"
TOP=$(pwd)
WEB=$TOP/dist  # output directory
KVER=6.19.3
KSRC=$TOP/kernel/linux-$KVER
JSLINUX=https://bellard.org/jslinux
what=${1:-all}

mkdir -p "$WEB"
cp "$TOP/rootfs/tinydock.cfg" "$WEB/tinydock.cfg"

build_kernel() {
    if [ ! -d "$KSRC" ]; then
        echo ">> downloading linux-$KVER"
        curl -fSL "https://cdn.kernel.org/pub/linux/kernel/v6.x/linux-$KVER.tar.xz" | tar xJ -C "$TOP/kernel"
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
    echo ">> converting to TinyEMU 9p layout"
    python3 -I "$TOP/tools/tar2vfsync.py" "$tmp/rootfs.tar" "$WEB/rootfs"
}

fetch_emulator() {
    # Bellard's x86_64 emulator (not redistributed here).
    for f in x86_64emu-wasm.js x86_64emu-wasm.wasm; do
        [ -s "$WEB/$f" ] && continue
        echo ">> fetching $f"
        curl -fsS -o "$WEB/$f" "$JSLINUX/$f"
    done
}

case $what in
    kernel) build_kernel ;;
    rootfs) build_rootfs ;;
    all)
        [ -s "$WEB/kernel-tinydock.bin" ] || build_kernel
        build_rootfs
        fetch_emulator
        ;;
    *) echo "usage: $0 [all|kernel|rootfs]"; exit 1 ;;
esac
echo ">> done: npx tinydock --disk ~/.tinydock/data.img"
