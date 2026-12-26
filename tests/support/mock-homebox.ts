import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

export interface MockHomeboxRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: IncomingMessage["headers"];
  bodyBytes: Buffer;
  bodyText: string;
  body: unknown;
}

export type MockHomeboxHandler = (request: MockHomeboxRequest, response: ServerResponse) => unknown;

export interface MockHomeboxServer {
  url: string;
  requests: MockHomeboxRequest[];
  close: () => Promise<void>;
}

export interface MockHomeboxOptions {
  beforeBody?: (request: IncomingMessage) => void | Promise<void>;
}

export async function startMockHomebox(handler: MockHomeboxHandler, options: MockHomeboxOptions = {}): Promise<MockHomeboxServer> {
  const requests: MockHomeboxRequest[] = [];
  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    let bodyBytes: Buffer;
    try {
      await options.beforeBody?.(req);
      bodyBytes = await readBody(req);
    } catch (error) {
      console.error("Mock Homebox failed", error);
      if (!res.headersSent && !res.destroyed) json(res, 500, { error: "Mock Homebox failed" });
      else res.destroy();
      return;
    }
    const bodyText = bodyBytes.toString("utf8");
    const request: MockHomeboxRequest = {
      method: req.method ?? "GET",
      path: url.pathname,
      query: url.searchParams,
      headers: req.headers,
      bodyBytes,
      bodyText,
      body: parseBody(bodyText),
    };
    requests.push(request);
    try {
      await handler(request, res);
    } catch (error) {
      console.error("Mock Homebox failed", error);
      json(res, 500, { error: "Mock Homebox failed" });
    }
  };
  const server = createServer((req, res) => void handle(req, res));

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Mock server did not bind to a TCP port");

  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: () => new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
  };
}

export function json(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks);
}

function parseBody(bodyText: string): unknown {
  if (!bodyText) return undefined;
  try {
    return JSON.parse(bodyText);
  } catch {
    return bodyText;
  }
}
