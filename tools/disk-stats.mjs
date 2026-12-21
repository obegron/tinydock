// Read and reset the counters for one instrumented VM.
export function diskStats(vm) {
  return new Promise((resolve, reject) => {
    if (vm.failure) return reject(vm.failure);
    const exited = () => reject(vm.failure);
    vm.once("exit", exited);
    function receive(message) {
      if (message.type !== "disk-stats") return;
      vm.worker.off("message", receive);
      vm.off("exit", exited);
      resolve(message.stats);
    }
    vm.worker.on("message", receive);
    vm.worker.postMessage({ type: "disk-stats" });
  });
}
