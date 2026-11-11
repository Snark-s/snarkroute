import { localServicePort } from "./local-service-endpoints";

export type FactoryMetric = {
  ok: boolean;
  confirmedRevenueUsd: number | null;
  publishedProducts: number | null;
  acceptedProductsInCatalog: number | null;
  observedAt: string;
  source: string;
  problems: string[];
};

type MetricEntry = { value?: unknown; confirmed?: unknown };

export async function readFactoryMetric(options: { fetchImpl?: typeof fetch; baseUrl?: string; now?: () => number } = {}): Promise<FactoryMetric> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const baseUrl = options.baseUrl ?? `http://127.0.0.1:${factoryPort()}`;
  const observedAt = new Date(options.now?.() ?? Date.now()).toISOString();
  const unavailable = (problem: string): FactoryMetric => ({ ok: false, confirmedRevenueUsd: null, publishedProducts: null,
    acceptedProductsInCatalog: null, observedAt, source: baseUrl, problems: [problem] });
  const controller = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      reject(new Error("таймаут 5 с"));
    }, 5_000);
  });
  const request = async (endpoint: "/api/metrics" | "/api/products"): Promise<Response> => {
    const response = await fetchImpl(`${baseUrl}${endpoint}`, { signal: controller.signal });
    if (!response.ok) {
      throw new Error(`Фабрика вернула не-2xx ответ: ${endpoint} status ${response.status}`);
    }
    return response;
  };
  try {
    const readSnapshot = async (): Promise<FactoryMetric> => {
      const [metricsResponse, productsResponse] = await Promise.all([request("/api/metrics"), request("/api/products")]);
      const [metricsBody, productsBody] = await Promise.all([
        metricsResponse.json() as Promise<{ metrics?: Record<string, MetricEntry> }>,
        productsResponse.json() as Promise<unknown>
      ]);
      const metrics = metricsBody?.metrics ?? {};
      const problems: string[] = [];
      const confirmedRevenueUsd = validRevenue(metrics.confirmed_revenue_usd, problems);
      const publishedProducts = validAcceptedAssets(metrics.accepted_assets, problems);
      const products = Array.isArray(productsBody) ? productsBody : Array.isArray((productsBody as { products?: unknown })?.products) ? (productsBody as { products: unknown[] }).products : null;
      const acceptedProductsInCatalog = products ? products.filter(item => (item as { state?: unknown })?.state === "accepted").length : null;
      if (!products) problems.push("Каталог товаров отсутствует или имеет неверный формат");
      if (publishedProducts !== null && acceptedProductsInCatalog !== null && publishedProducts !== acceptedProductsInCatalog) {
        problems.push(`Опубликованные товары расходятся: метрика ${publishedProducts}, каталог ${acceptedProductsInCatalog}`);
      }
      return { ok: true, confirmedRevenueUsd, publishedProducts, acceptedProductsInCatalog, observedAt, source: baseUrl, problems };
    };
    return await Promise.race([readSnapshot(), timeout]);
  } catch (error) {
    controller.abort();
    const reason = timedOut ? "таймаут 5 с" : error instanceof Error ? error.message : String(error);
    return unavailable(`Метрика Фабрики недоступна: ${reason}`);
  } finally {
    controller.abort();
    if (timer) clearTimeout(timer);
  }
}

function validRevenue(entry: MetricEntry | undefined, problems: string[]): number | null {
  if (entry?.confirmed !== true || typeof entry.value !== "number" || !Number.isFinite(entry.value) || entry.value < 0) {
    problems.push("подтверждённая выручка: отсутствует корректное подтверждённое значение");
    return null;
  }
  return entry.value;
}

function validAcceptedAssets(entry: MetricEntry | undefined, problems: string[]): number | null {
  if (entry?.confirmed !== true || typeof entry.value !== "number" || !Number.isFinite(entry.value)) {
    problems.push("опубликованные товары: отсутствует подтверждённое числовое значение");
    return null;
  }
  return entry.value;
}

function factoryPort(): number {
  try { return localServicePort("factory"); } catch { return 4891; }
}
