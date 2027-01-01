import { lookup } from "node:dns/promises";
import net from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { HomeboxClient, publicHttpUrl } from "../../src/homebox-client.js";
import { startMockHomebox, type MockHomeboxHandler, type MockHomeboxServer } from "../support/mock-homebox.js";

vi.mock("node:dns/promises", () => ({ lookup: vi.fn() }));

const PUBLIC_ADDRESS = "93.184.215.14";
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00]);
const MAX_BYTES = 64;

let mock: MockHomeboxServer | undefined;
let connectedTo: Array<{ host?: string; port: number }> = [];

const resolvesTo = (...addresses: string[]): void => {
  vi.mocked(lookup).mockImplementation((async () => addresses.map((address) => ({ address, family: net.isIP(address) }))) as unknown as typeof lookup);
};

/** Serves the "public" host from a local server: only the TCP connection is redirected, after the address checks. */
async function serve(handler: MockHomeboxHandler): Promise<void> {
  mock = await startMockHomebox(handler);
  const port = Number(new URL(mock.url).port);
  const connect = net.createConnection.bind(net) as (options: net.NetConnectOpts) => net.Socket;
  vi.spyOn(net, "createConnection").mockImplementation(((options: net.TcpNetConnectOpts) => {
    connectedTo.push({ host: options.host, port: options.port });
    return connect({ ...options, host: "127.0.0.1", port });
  }) as typeof net.createConnection);
}

const download = (url: string, timeoutMs = 5_000) => new HomeboxClient("http://127.0.0.1:1", timeoutMs, MAX_BYTES, MAX_BYTES).fetchPublicUrlFile(url);

beforeEach(() => {
  resolvesTo(PUBLIC_ADDRESS);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.mocked(lookup).mockReset();
  connectedTo = [];
  await mock?.close();
  mock = undefined;
});

describe("public URL checks", () => {
  it.each([
    "0.1.2.3",
    "10.0.0.0",
    "100.64.0.0",
    "100.127.255.255",
    "127.0.0.1",
    "169.254.169.254",
    "172.16.0.0",
    "172.31.255.255",
    "192.0.0.1",
    "192.0.2.1",
    "192.168.0.1",
    "198.18.0.0",
    "198.19.255.255",
    "198.51.100.1",
    "203.0.113.1",
    "224.0.0.1",
    "255.255.255.255",
    "[::1]",
    "[::ffff:10.0.0.1]",
    "[fd00::1]",
    "[fe80::1]",
    "[ff02::1]",
    "localhost",
    "printer.localhost",
  ])("rejects %s", (host) => {
    expect(() => publicHttpUrl(`http://${host}/photo.jpg`)).toThrow(/must not target/);
  });

  it.each([
    "9.255.255.255",
    "11.0.0.0",
    "100.63.255.255",
    "100.128.0.0",
    "126.255.255.255",
    "128.0.0.0",
    "169.253.255.255",
    "169.255.0.0",
    "172.15.255.255",
    "172.32.0.0",
    "192.0.1.1",
    "192.0.3.1",
    "192.167.255.255",
    "192.169.0.0",
    "198.17.255.255",
    "198.20.0.0",
    "198.51.101.1",
    "203.0.114.1",
    "223.255.255.255",
  ])("accepts %s, which is next to a reserved range", (host) => {
    expect(publicHttpUrl(`http://${host}/photo.jpg`).hostname).toBe(host);
  });

  it.each([
    ["not a url", /Invalid public URL/],
    ["ftp://photos.example.com/a.jpg", /must use http or https/],
    ["https://user@photos.example.com/a.jpg", /must not include credentials/],
    ["https://:secret@photos.example.com/a.jpg", /must not include credentials/],
  ])("rejects %s", (url, reason) => {
    expect(() => publicHttpUrl(url)).toThrow(reason);
  });
});

describe("public URL download", () => {
  it.each([
    ["a private address", ["10.0.0.5"]],
    ["the cloud metadata address", ["169.254.169.254"]],
    ["an IPv4-mapped loopback address", ["::ffff:127.0.0.1"]],
    ["a unique local IPv6 address", ["fd00::1"]],
    ["a public and a private address", [PUBLIC_ADDRESS, "192.168.1.1"]],
  ])("does not connect when the host resolves to %s", async (_name, addresses) => {
    await serve((_req, res) => res.end(PNG));
    resolvesTo(...addresses);

    await expect(download("http://photos.example.com/a.png")).rejects.toThrow(/resolves to private, loopback/);
    expect(connectedTo).toEqual([]);
  });

  it("does not connect when the host does not resolve", async () => {
    await serve((_req, res) => res.end(PNG));
    resolvesTo();

    await expect(download("http://photos.example.com/a.png")).rejects.toThrow(/'photos\.example\.com' did not resolve/);
    expect(connectedTo).toEqual([]);
  });

  it("asks again when a resolver answers without addresses", async () => {
    await serve((_req, res) => res.end(PNG));
    vi.mocked(lookup)
      .mockResolvedValueOnce([{ address: "", family: 4 }] as never)
      .mockResolvedValueOnce([{ address: PUBLIC_ADDRESS }] as never);

    await expect(download("http://photos.example.com/a.png")).resolves.toMatchObject({ contentLength: PNG.length });
    expect(connectedTo).toEqual([{ host: PUBLIC_ADDRESS, port: 80 }]);
  });

  it("connects to the checked address and keeps the host name, path and query", async () => {
    await serve((_req, res) => res.end(PNG));

    const file = await download("http://photos.example.com:8080/shelf/my%20drill.png?size=1");

    expect(file).toEqual({ url: "http://photos.example.com:8080/shelf/my%20drill.png?size=1", fileName: "my drill.png", contentType: "image/png", contentLength: PNG.length, base64: PNG.toString("base64") });
    expect(connectedTo).toEqual([{ host: PUBLIC_ADDRESS, port: 8080 }]);
    expect(mock!.requests[0]).toMatchObject({ method: "GET", path: "/shelf/my%20drill.png", headers: { host: "photos.example.com:8080", "user-agent": "homebox-mcp" } });
    expect(mock!.requests[0]!.headers.authorization).toBeUndefined();
  });

  it("checks the address of every redirect target", async () => {
    await serve((_req, res) => res.writeHead(302, { location: "http://internal.example.com/a.png" }).end());
    vi.mocked(lookup).mockImplementation((async (host: string) => [{ address: host === "internal.example.com" ? "10.0.0.5" : PUBLIC_ADDRESS, family: 4 }]) as unknown as typeof lookup);

    await expect(download("http://photos.example.com/a.png")).rejects.toThrow(/'internal\.example\.com' resolves to private/);
    expect(connectedTo).toHaveLength(1);
  });

  it.each([
    ["a redirect to a loopback address", { location: "http://127.0.0.1/a.png" }, /must not target private/],
    ["a redirect without a Location header", {}, /did not include Location header/],
  ])("rejects %s", async (_name, headers, reason) => {
    await serve((_req, res) => res.writeHead(302, headers).end());

    await expect(download("http://photos.example.com/a.png")).rejects.toThrow(reason);
    expect(connectedTo).toHaveLength(1);
  });

  it("follows five redirects", async () => {
    await serve((req, res) => {
      const step = Number(req.path.slice(1));
      if (step < 5) res.writeHead(302, { location: `/${step + 1}` }).end();
      else res.end(PNG);
    });

    await expect(download("http://photos.example.com/0")).resolves.toMatchObject({ url: "http://photos.example.com/5" });
  });

  it("stops after five redirects", async () => {
    await serve((_req, res) => res.writeHead(302, { location: "/again" }).end());

    await expect(download("http://photos.example.com/a.png")).rejects.toThrow(/redirect limit exceeded/);
    expect(connectedTo).toHaveLength(6);
  });

  it.each([199, 300, 404])("rejects the answer %s", async (status) => {
    await serve((_req, res) => res.writeHead(status).end(PNG));

    await expect(download("http://photos.example.com/a.png", 500)).rejects.toThrow(/Public URL fetch/);
  });

  it("accepts content of exactly the upload limit", async () => {
    const content = Buffer.concat([PNG, Buffer.alloc(MAX_BYTES - PNG.length)]);
    await serve((_req, res) => res.end(content));

    await expect(download("http://photos.example.com/a.png")).resolves.toMatchObject({ contentLength: MAX_BYTES });
  });

  it.each([
    ["announced", { "content-length": String(MAX_BYTES + 1) }],
    ["streamed", {}],
  ])("rejects %s content over the upload limit", async (_name, headers) => {
    await serve((_req, res) => {
      res.writeHead(200, headers);
      res.write(PNG);
      res.end(Buffer.alloc(MAX_BYTES + 1 - PNG.length));
    });

    await expect(download("http://photos.example.com/a.png")).rejects.toThrow(`Public URL content exceeds HOMEBOX_MCP_MAX_UPLOAD_BYTES (${MAX_BYTES})`);
  });

  it.each([
    ["a web page", "text/html; charset=utf-8", "<html></html>", /not a direct image URL; got text\/html/],
    ["content that is not an image", "image/png", "plain text", /did not return a recognized image file/],
    ["an image with another declared type", "image/jpeg", PNG, /image/i],
  ])("rejects %s", async (_name, contentType, body, reason) => {
    await serve((_req, res) => res.writeHead(200, { "content-type": contentType }).end(body));

    await expect(download("http://photos.example.com/a.png")).rejects.toThrow(reason);
  });

  it("names a file from an address without a path", async () => {
    await serve((_req, res) => res.end(PNG));

    await expect(download("http://photos.example.com/")).resolves.toMatchObject({ fileName: "photo" });
  });

  it("gives up after the request timeout", async () => {
    await serve(() => undefined);

    await expect(download("http://photos.example.com/a.png", 100)).rejects.toThrow("Public URL fetch timed out after 100ms");
  });
});
