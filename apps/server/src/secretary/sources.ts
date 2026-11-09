import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { request } from "node:https";

export type DiscussionSource = { id: string; title: string; url?: string; text?: string; error?: string; checkedAt: string };

/** Public documents only: DNS is checked and pinned, including on each redirect. No cookies or credentials. */
export function publicAddress(address: string): boolean {
  if (isIP(address) === 4) {
    const [a, b] = address.split(".").map(Number);
    return !(a === 0 || a === 10 || a === 127 || a >= 224 || a === 169 && b === 254 || a === 172 && b >= 16 && b <= 31 || a === 192 && (b === 168 || b === 0) || a === 100 && b >= 64 && b <= 127 || a === 198 && (b === 18 || b === 19));
  }
  // Only global IPv6 unicast. Mapped IPv4, loopback, unique/link-local and multicast stay out.
  return isIP(address) === 6 && /^[23][0-9a-f]{3}:/i.test(address) && !/^2001:(?:0:|db8:)/i.test(address);
}

export function publicSourceUrl(value: string): URL {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.port && url.port !== "443" || url.hostname === "localhost" || isIP(url.hostname.replace(/^\[|\]$/g, "")) && !publicAddress(url.hostname.replace(/^\[|\]$/g, ""))) throw new Error("Источник должен быть публичной HTTPS-ссылкой без авторизации.");
  url.hash = "";
  return url;
}

export async function readPublicSource(value: string, redirects = 0): Promise<string> {
  if (redirects > 3) throw new Error("Слишком много перенаправлений источника.");
  const url = publicSourceUrl(value);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12_000);
  try {
    const addresses = await Promise.race([
      lookup(url.hostname, { all: true }),
      new Promise<never>((_resolve, reject) => controller.signal.addEventListener("abort", () => reject(new Error("Источник не ответил за 12 секунд.")), { once: true }))
    ]);
    if (!addresses.length || addresses.some(entry => !publicAddress(entry.address))) throw new Error("Источник разрешается в непубличный адрес.");
    const pinned = addresses.find(entry => entry.family === 4) ?? addresses[0];
    const result = await new Promise<{ redirect?: string; text?: string }>((resolve, reject) => {
      const req = request(url, { signal: controller.signal, family: pinned.family, headers: { Accept: "text/html, text/plain, application/json", "Accept-Encoding": "identity", "User-Agent": "SnarkRoute-Secretary/1.0" }, lookup: (_host, _options, done) => done(null, pinned.address, pinned.family) }, response => {
        if ([301, 302, 303, 307, 308].includes(response.statusCode ?? 0) && response.headers.location) { response.resume(); resolve({ redirect: new URL(response.headers.location, url).href }); return; }
        if (response.statusCode !== 200) { response.resume(); reject(new Error(`Источник вернул HTTP ${response.statusCode}.`)); return; }
        if (response.headers["content-encoding"] && response.headers["content-encoding"] !== "identity") { response.resume(); reject(new Error("Источник прислал сжатый формат вместо запрошенного текста.")); return; }
        if (!/^(text\/(?:html|plain)|application\/(?:json|xhtml\+xml))/i.test(response.headers["content-type"] ?? "")) { response.resume(); reject(new Error("Этот формат источника пока не читается; сохранена ссылка.")); return; }
        const chunks: Buffer[] = []; let bytes = 0;
        response.on("data", (chunk: Buffer) => { bytes += chunk.length; if (bytes > 512_000) req.destroy(new Error("Источник больше 512 КБ.")); else chunks.push(chunk); });
        response.on("error", reject);
        response.on("end", () => resolve({ text: Buffer.concat(chunks).toString("utf8") }));
      });
      req.on("error", reject); req.end();
    });
    if (result.redirect) return readPublicSource(result.redirect, redirects + 1);
    const raw = result.text ?? "";
    const links = [...raw.matchAll(/href=["']([^"'#]+)["']/gi)].flatMap(match => { try { const link = new URL(match[1], url); return link.protocol === "https:" && !link.username && !link.password ? [link.href] : []; } catch { return []; } });
    const content = raw.replace(/<(script|style|nav|footer)\b[^>]*>[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/\s+/g, " ").trim().slice(0, 18_000);
    return `${content}${links.length ? `\n\nСсылки документа (ещё не прочитаны):\n${[...new Set(links)].slice(0, 40).join("\n")}` : ""}`;
  } finally { clearTimeout(timer); }
}
