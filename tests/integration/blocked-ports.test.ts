import { createServer } from "node:net";
import { describe, expect, it } from "vitest";

import { BLOCKED_PORTS } from "../support/reserve-blocked-ports.js";

describe("ports that fetch refuses", () => {
  it("are all known to the test setup", async () => {
    const refused: number[] = [];
    for (let first = 1024; first <= 65_535; first += 512) {
      const ports = Array.from({ length: Math.min(512, 65_536 - first) }, (_, index) => first + index);
      const answers = await Promise.all(ports.map(refusedByFetch));
      refused.push(...ports.filter((_, index) => answers[index]));
    }

    expect(refused).toEqual(BLOCKED_PORTS);
  });

  it("are taken during a run, so no test server can get one", async () => {
    const free: number[] = [];
    for (const port of BLOCKED_PORTS) {
      if (await canListen(port)) free.push(port);
    }

    expect(free).toEqual([]);
  });
});

/** Asks `fetch` itself. The dispatcher stops every allowed request before it opens a connection. */
async function refusedByFetch(port: number): Promise<boolean> {
  const dispatcher = {
    dispatch: () => {
      throw new Error("allowed port");
    },
  };
  try {
    await fetch(`http://127.0.0.1:${port}/`, { dispatcher } as unknown as RequestInit);
    return false;
  } catch (error) {
    return ((error as Error).cause as Error | undefined)?.message === "bad port";
  }
}

function canListen(port: number): Promise<boolean> {
  const server = createServer();
  return new Promise((resolve) => {
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });
}
