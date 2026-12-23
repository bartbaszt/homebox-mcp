// homebox-mcp
// Copyright (C) 2026 Bartłomiej Basztura
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.

import { Worker } from "node:worker_threads";

import { HomeboxMcpError } from "./errors.js";

interface Waiter {
  resolve: () => void;
}

export class HeicConverter {
  private active = 0;
  private readonly waiters: Waiter[] = [];
  private readonly concurrency: number;
  private readonly queueLimit: number;

  constructor(concurrency = 1, private readonly timeoutMs = 30_000) {
    this.concurrency = Math.max(1, Math.min(4, concurrency));
    this.queueLimit = Math.max(4, this.concurrency * 4);
  }

  async convert(buffer: Buffer): Promise<Buffer> {
    await this.acquire();
    try {
      return await this.runWorker(buffer);
    } finally {
      this.release();
    }
  }

  private async acquire(): Promise<void> {
    if (this.active < this.concurrency) {
      this.active += 1;
      return;
    }
    if (this.waiters.length >= this.queueLimit) {
      throw new HomeboxMcpError("validation", "HEIC conversion queue is full; retry later");
    }
    await new Promise<void>((resolve) => this.waiters.push({ resolve }));
    this.active += 1;
  }

  private release(): void {
    this.active -= 1;
    this.waiters.shift()?.resolve();
  }

  private runWorker(buffer: Buffer): Promise<Buffer> {
    const devSource = import.meta.url.endsWith(".ts");
    const workerUrl = new URL(devSource ? "./heic-worker.ts" : "./heic-worker.js", import.meta.url);
    const worker = new Worker(workerUrl, {
      execArgv: devSource ? ["--import", "tsx"] : [],
      resourceLimits: { maxOldGenerationSizeMb: 512, maxYoungGenerationSizeMb: 64 },
    });

    return new Promise<Buffer>((resolve, reject) => {
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      const finish = (error?: Error, value?: Buffer) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        void worker.terminate().catch(() => undefined);
        if (error) reject(error);
        else resolve(value as Buffer);
      };

      timer = setTimeout(() => {
        finish(new HomeboxMcpError("validation", `HEIC conversion timed out after ${this.timeoutMs}ms`));
      }, this.timeoutMs);
      worker.once("message", (message: { jpeg?: Uint8Array; error?: string }) => {
        if (message.error) {
          finish(new HomeboxMcpError("validation", `HEIC image could not be converted to JPEG: ${message.error}`));
        } else if (message.jpeg) {
          finish(undefined, Buffer.from(message.jpeg));
        } else {
          finish(new HomeboxMcpError("validation", "HEIC conversion worker returned no image"));
        }
      });
      worker.once("error", (error) => {
        finish(new HomeboxMcpError("validation", `HEIC conversion failed: ${(error as Error).message}`));
      });
      worker.once("exit", (code) => {
        if (!settled) finish(new HomeboxMcpError("validation", `HEIC conversion worker exited with code ${code}`));
      });

      const heic = new Uint8Array(buffer);
      worker.postMessage({ heic }, [heic.buffer as ArrayBuffer]);
    });
  }
}
