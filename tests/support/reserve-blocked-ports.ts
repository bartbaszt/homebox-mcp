import { createServer, type Server } from "node:net";

/** Ports above 1023 that `fetch` refuses with "bad port" before it connects. */
export const BLOCKED_PORTS = [1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080];

/**
 * Test servers listen on port 0 and can be given any free port of the dynamic range, which on Windows
 * may start at 1024. Taking the refused ports for the whole run keeps them away from those servers.
 */
export default async function reserveBlockedPorts(): Promise<() => Promise<void>> {
  const servers = await Promise.all(BLOCKED_PORTS.map(reserve));
  return async () => {
    const taken = servers.filter((server) => server !== undefined);
    await Promise.all(taken.map((server) => new Promise((resolve) => server.close(resolve))));
  };
}

/** Returns nothing when another process already has the port, which keeps it away from the tests too. */
function reserve(port: number): Promise<Server | undefined> {
  const server = createServer((socket) => socket.destroy());
  return new Promise((resolve) => {
    server.once("error", () => resolve(undefined));
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}
