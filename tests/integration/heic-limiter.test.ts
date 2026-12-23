import { describe, expect, it } from "vitest";

import { TaskLimiter } from "../../src/heic-converter.js";

describe("HEIC task limiter", () => {
  it("passes a released slot directly to the next waiter without exceeding the limit", async () => {
    const limiter = new TaskLimiter(2);
    await limiter.acquire();
    await limiter.acquire();

    let thirdDone = false;
    const third = limiter.acquire().then(() => {
      thirdDone = true;
    });
    limiter.release();
    const fourth = limiter.acquire();

    await third;
    expect(thirdDone).toBe(true);
    expect(limiter.active).toBeLessThanOrEqual(2);

    limiter.release();
    await fourth;
    expect(limiter.active).toBeLessThanOrEqual(2);

    limiter.release();
    limiter.release();
  });
});
