import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";

export interface TestAccess {
  url: string;
  login: string;
  password: string;
}

/** Real Homebox tests run only on request. */
export const e2eEnabled = process.env.HOMEBOX_E2E === "1";
export const e2eWritesEnabled = e2eEnabled && process.env.HOMEBOX_E2E_DESTRUCTIVE === "1";

/** Address of a throwaway Homebox with open registration. Never set it to an instance with real data. */
const disposableUrl = process.env.HOMEBOX_E2E_URL?.trim();
export const e2eDisposableEnabled = e2eWritesEnabled && Boolean(disposableUrl);

const accessFile = process.env.HOMEBOX_TEST_ACCESS_FILE ?? "C:\\__program\\HomeboxAiHelper\\.test-access";

/** Returns a new user of the disposable instance, or the account from the access file when no such instance is set. */
export async function testAccess(): Promise<TestAccess> {
  return disposableUrl ? registerUser(disposableUrl) : readAccessFile(accessFile);
}

async function registerUser(url: string): Promise<TestAccess> {
  const login = `e2e-${randomUUID()}@example.com`;
  const password = randomUUID();
  const response = await fetch(new URL("/api/v1/users/register", url), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "homebox-mcp e2e", email: login, password }),
  });
  if (!response.ok) throw new Error(`HOMEBOX_E2E_URL did not register a test user (${response.status}): ${await response.text()}`);
  return { url, login, password };
}

function readAccessFile(path: string): TestAccess {
  if (!existsSync(path)) throw new Error(`Missing HOMEBOX_TEST_ACCESS_FILE: ${path}`);
  const values: Record<string, string> = {};
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const match = /^(url|login|password):\s*(.*)$/.exec(line.trim());
    if (match) values[match[1]] = match[2];
  }
  if (!values.url || !values.login || !values.password) throw new Error(`Invalid access file: ${path}`);
  return { url: values.url, login: values.login, password: values.password };
}
