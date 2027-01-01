// The port of the VM that leads to a port in one of its containers. apiPort: of Docker's API.
export async function publishedPort(apiPort, container, port, signal) {
  if (typeof container !== "string" || !container) throw new TypeError("endpoint requires a container name");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new TypeError("endpoint requires the port inside the container");
  const response = await fetch(`http://127.0.0.1:${apiPort}/containers/${encodeURIComponent(container)}/json`, { signal });
  if (response.status === 404) throw new Error(`there is no container ${container} in this VM`);
  if (!response.ok) throw new Error(`Docker cannot inspect ${container} (HTTP ${response.status})`);
  const { State, HostConfig, NetworkSettings } = await response.json();
  if (!State.Running) throw new Error(`container ${container} is not running`);
  // With the network of the VM, the container's port is the VM's port.
  const published = HostConfig?.NetworkMode === "host" ? port : Number(NetworkSettings?.Ports?.[`${port}/tcp`]?.[0]?.HostPort);
  if (!published) throw new Error(`container ${container} does not publish port ${port}. Start it with -p ${port}`);
  return published;
}
