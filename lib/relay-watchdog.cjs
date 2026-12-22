// Preloaded into the rootlessRelay child: exit when the launcher goes away
// (the IPC channel closes), even if the launcher was killed with SIGKILL.
process.on("disconnect", () => process.exit(0));

// Ctrl-C reaches every process of the terminal's group. The launcher still
// needs the network while the guest shuts down, and stops the relay itself.
process.on("SIGINT", () => {});
