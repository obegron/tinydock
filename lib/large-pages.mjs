// A VM's memory is one block of up to 4 GB, read and written in no order, so the
// processor often has to look up where a 4 KB page is. Linux can use 2 MB pages,
// but many systems do so only where a program asks. Node can ask only through
// node:ffi, which is new and experimental. Without it, or on another system,
// nothing changes. TINYDOCK_LARGE_PAGES=0 turns this off.
const MADV_HUGEPAGE = 14;
let advise;

function open() {
  if (process.platform !== "linux" || process.env.TINYDOCK_LARGE_PAGES === "0") return () => false;
  const { emitWarning } = process;
  process.emitWarning = () => {}; // that node:ffi is experimental
  try {
    const ffi = process.getBuiltinModule("node:ffi");
    const { functions } = ffi.dlopen(null, { madvise: { arguments: ["pointer", "u64", "i32"], return: "i32" } });
    return buffer => functions.madvise(ffi.getRawPointer(buffer), BigInt(buffer.byteLength), MADV_HUGEPAGE) === 0;
  } catch { return () => false; } finally { process.emitWarning = emitWarning; }
}

// Returns whether Linux accepted it. Memory that grows later needs another call.
export function largePages(buffer) {
  advise ??= open();
  try { return advise(buffer); } catch { return false; }
}
