import { describe, expect, it, vi } from "vitest";
import { readFactoryMetric } from "./factory-metric";

function fetcher(metrics: Record<string, unknown>, products: unknown[] = []) {
  return vi.fn(async (input: string | URL | Request) => new Response(JSON.stringify(String(input).endsWith("/api/metrics") ? { metrics } : { products })) ) as typeof fetch;
}

describe("D-08 factory metric guard", () => {
  it("counts only confirmed revenue, including a confirmed zero", async () => {
    const result = await readFactoryMetric({ fetchImpl: fetcher({
      confirmed_revenue_usd: { value: 0, confirmed: true }, reported_revenue_usd: { value: 100, confirmed: false },
      accepted_assets: { value: 0, confirmed: true }
    }), baseUrl: "http://factory" });
    expect(result.confirmedRevenueUsd).toBe(0);
    expect(result.publishedProducts).toBe(0);
  });

  it.each([
    [undefined], [{ value: null, confirmed: true }], [{ value: "10", confirmed: true }],
    [{ value: 10, confirmed: false }], [{ value: -1, confirmed: true }], [{ value: Infinity, confirmed: true }]
  ])("returns null and a problem for invalid revenue %#", async (confirmed_revenue_usd) => {
    const result = await readFactoryMetric({ fetchImpl: fetcher({ confirmed_revenue_usd, accepted_assets: { value: 0, confirmed: true } }), baseUrl: "http://factory" });
    expect(result.confirmedRevenueUsd).toBeNull();
    expect(result.problems.join(" ")).toMatch(/выручка/);
  });

  it("never counts reported revenue, even when it is marked confirmed", async () => {
    const result = await readFactoryMetric({ fetchImpl: fetcher({
      reported_revenue_usd: { value: 100, confirmed: true }, accepted_assets: { value: 0, confirmed: true }
    }), baseUrl: "http://factory" });
    expect(result.confirmedRevenueUsd).toBeNull();
    expect(result.problems.join(" ")).toMatch(/выручка/);
  });

  it.each([
    [undefined], [{ value: null, confirmed: true }], [{ value: "7", confirmed: true }],
    [{ value: 7, confirmed: false }], [{ value: Infinity, confirmed: true }],
    [{ value: NaN, confirmed: true }]
  ])("returns null and a problem for invalid accepted_assets %#", async (accepted_assets) => {
    const result = await readFactoryMetric({ fetchImpl: fetcher({ confirmed_revenue_usd: { value: 1, confirmed: true }, accepted_assets }), baseUrl: "http://factory" });
    expect(result.publishedProducts).toBeNull();
    expect(result.problems.join(" ")).toMatch(/товары/);
  });

  it("uses a confirmed negative accepted_assets value without inventing an extra constraint", async () => {
    const value = -1;
    const result = await readFactoryMetric({ fetchImpl: fetcher({
      confirmed_revenue_usd: { value: 1, confirmed: true }, accepted_assets: { value, confirmed: true }
    }), baseUrl: "http://factory" });
    expect(result.publishedProducts).toBe(value);
  });

  it.each([1.5, Number.MAX_SAFE_INTEGER + 1])("accepts a finite non-negative accepted_assets value: %s", async (value) => {
    const result = await readFactoryMetric({ fetchImpl: fetcher({
      confirmed_revenue_usd: { value: 1, confirmed: true }, accepted_assets: { value, confirmed: true }
    }), baseUrl: "http://factory" });
    expect(result.publishedProducts).toBe(value);
  });

  it("reports disagreement between the metric and accepted catalog products", async () => {
    const products = [...Array.from({ length: 5 }, () => ({ state: "accepted" })), { state: "draft" }];
    const fetchImpl = fetcher({ confirmed_revenue_usd: { value: 1, confirmed: true }, accepted_assets: { value: 7, confirmed: true } }, products);
    const result = await readFactoryMetric({ fetchImpl, baseUrl: "http://factory" });
    expect(result.publishedProducts).toBe(7);
    expect(result.acceptedProductsInCatalog).toBe(5);
    expect(result.problems.join(" ")).toMatch(/7.*5/);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("preserves the mismatch from the requested snapshot without rereading it", async () => {
    let metricsReads = 0;
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      if (String(input).endsWith("/api/metrics")) {
        metricsReads += 1;
        return new Response(JSON.stringify({ metrics: {
          confirmed_revenue_usd: { value: 1, confirmed: true },
          accepted_assets: { value: metricsReads === 1 ? 7 : 5, confirmed: true }
        } }));
      }
      return new Response(JSON.stringify({ products: Array.from({ length: 5 }, () => ({ state: "accepted" })) }));
    }) as typeof fetch;
    const result = await readFactoryMetric({ fetchImpl, baseUrl: "http://factory" });
    expect(result.publishedProducts).toBe(7);
    expect(result.acceptedProductsInCatalog).toBe(5);
    expect(result.problems.join(" ")).toMatch(/7.*5/);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("turns an unavailable Factory into ok=false without throwing", async () => {
    const result = await readFactoryMetric({ fetchImpl: vi.fn(async () => { throw new Error("connection refused"); }) as typeof fetch, baseUrl: "http://factory" });
    expect(result).toMatchObject({ ok: false, confirmedRevenueUsd: null, publishedProducts: null, acceptedProductsInCatalog: null });
    expect(result.problems.join(" ")).toMatch(/connection refused/);
  });

  it("aborts the other request when one request fails", async () => {
    let otherRequestAborted = false;
    const fetchImpl = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      if (String(input).endsWith("/api/metrics")) return Promise.reject(new Error("metrics failed"));
      return new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => {
        otherRequestAborted = true;
        reject(new Error("aborted"));
      }));
    }) as typeof fetch;
    const result = await readFactoryMetric({ fetchImpl, baseUrl: "http://factory" });
    expect(result.ok).toBe(false);
    expect(result.problems.join(" ")).toMatch(/metrics failed/);
    expect(otherRequestAborted).toBe(true);
  });

  it("treats non-2xx responses as unavailable", async () => {
    const result = await readFactoryMetric({ fetchImpl: vi.fn(async () => new Response("no", { status: 503 })) as typeof fetch, baseUrl: "http://factory" });
    expect(result.ok).toBe(false);
    expect(result.problems.join(" ")).toMatch(/503/);
  });

  it("reports an immediate non-2xx response and aborts the pending sibling request", async () => {
    let productsAborted = false;
    const fetchImpl = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      if (String(input).endsWith("/api/metrics")) return Promise.resolve(new Response("no", { status: 503 }));
      return new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => {
        productsAborted = true;
        reject(new Error("aborted"));
      }));
    }) as typeof fetch;
    const result = await readFactoryMetric({ fetchImpl, baseUrl: "http://factory" });
    expect(result.ok).toBe(false);
    expect(result.problems.join(" ")).toMatch(/\/api\/metrics.*503/);
    expect(productsAborted).toBe(true);
  });

  it("times out after five seconds without throwing", async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = vi.fn((_input: string | URL | Request, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      })) as typeof fetch;
      const pending = readFactoryMetric({ fetchImpl, baseUrl: "http://factory" });
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(pending).resolves.toMatchObject({ ok: false, confirmedRevenueUsd: null, publishedProducts: null });
      expect((await pending).problems.join(" ")).toMatch(/таймаут 5 с/);
    } finally {
      vi.useRealTimers();
    }
  });

  it("applies the five-second timeout while response bodies are being decoded", async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = vi.fn(async (input: string | URL | Request) => {
        if (String(input).endsWith("/api/metrics")) {
          return new Response(new ReadableStream({ start() { /* keep the body pending */ } }));
        }
        return new Response(JSON.stringify({ products: [] }));
      }) as typeof fetch;
      const pending = readFactoryMetric({ fetchImpl, baseUrl: "http://factory" });
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(pending).resolves.toMatchObject({ ok: false, confirmedRevenueUsd: null, publishedProducts: null });
      expect((await pending).problems.join(" ")).toMatch(/таймаут 5 с/);
    } finally {
      vi.useRealTimers();
    }
  });
});
