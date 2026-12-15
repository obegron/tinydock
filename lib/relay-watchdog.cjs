// Preloaded into the rootlessRelay child: exit when the launcher goes away
// (the IPC channel closes), even if the launcher was killed with SIGKILL.
process.on("disconnect", () => process.exit(0));
