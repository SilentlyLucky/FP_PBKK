import { connect, createServer } from "node:net";
import { networkInterfaces, release } from "node:os";

/**
 * @param {Record<string, Array<{family: string | number, address: string, internal: boolean}> | undefined>} interfaces
 * @param {Record<string, string | undefined>} environment
 * @param {string} kernelRelease
 */
export function findWslHostAddress(
  interfaces = networkInterfaces(),
  environment = process.env,
  kernelRelease = release(),
) {
  const isWsl = Boolean(
    environment.WSL_DISTRO_NAME ||
    environment.WSL_INTEROP ||
    /microsoft/iu.test(kernelRelease),
  );
  if (!isWsl) return null;

  const addresses = Object.entries(interfaces).flatMap(([name, entries]) =>
    (entries ?? [])
      .filter(
        (entry) =>
          !entry.internal &&
          (entry.family === "IPv4" || entry.family === 4) &&
          entry.address,
      )
      .map((entry) => ({ name, address: entry.address })),
  );
  return (
    addresses.find((entry) => entry.name === "eth0")?.address ??
    addresses[0]?.address ??
    null
  );
}

function isPortAvailable(host, port) {
  return new Promise((resolve) => {
    const server = createServer();
    server.once("error", () => resolve(false));
    server.listen(port, host, () => server.close(() => resolve(true)));
  });
}

export async function findAvailablePort(host, start = 3000, end = 3099) {
  for (let port = start; port <= end; port += 1) {
    if (await isPortAvailable(host, port)) return port;
  }
  throw new Error(
    `No available web port on ${host} between ${start} and ${end}.`,
  );
}

export function webDevArguments(host, port) {
  return [
    "pnpm",
    "--filter",
    "@promptlab/web",
    "exec",
    "next",
    "dev",
    "--webpack",
    "--hostname",
    host,
    "--port",
    String(port),
  ];
}

/**
 * Host and port of a PostgreSQL or Redis URL, or null when the URL is unusable.
 * @param {string | undefined} value
 * @param {string[]} protocols
 * @param {number} defaultPort
 */
export function serviceEndpoint(value, protocols, defaultPort) {
  let url;
  try {
    url = new URL(value ?? "");
  } catch {
    return null;
  }
  if (!protocols.includes(url.protocol) || !url.hostname) return null;
  return {
    host: url.hostname.replace(/^\[|\]$/gu, ""),
    port: url.port ? Number(url.port) : defaultPort,
  };
}

/**
 * @param {string} host
 * @param {number} port
 */
export function canConnect(host, port, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    const finish = (ok) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}
