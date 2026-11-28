/**
 * Plain-HTTP reader helpers: turn fetched HTML into compact text without a browser, and decide whether the page
 * really needs JavaScript (then SnarkBrowser takes over).
 */

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " ", laquo: "«", raquo: "»", mdash: "—", ndash: "–", hellip: "…", copy: "©", reg: "®", trade: "™", middot: "·", bull: "•", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“" };

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code: string) => {
    if (code[0] === "#") {
      const value = code[1].toLowerCase() === "x" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(value) && value > 0 && value < 0x110000 ? String.fromCodePoint(value) : whole;
    }
    return ENTITIES[code.toLowerCase()] ?? whole;
  });
}

export type HtmlDigest = {
  title: string;
  description?: string;
  text: string;
  textChars: number;
  truncated: boolean;
  links: Array<{ url: string; text: string }>;
  linksTotal: number;
  needsBrowser: boolean;
  reasons: string[];
};

export function digestHtml(html: string, baseUrl: string, options: { maxChars?: number; maxLinks?: number } = {}): HtmlDigest {
  const maxChars = options.maxChars ?? 20_000;
  const title = decodeEntities((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "").replace(/\s+/g, " ").trim()).slice(0, 300);
  const description = decodeEntities(html.match(/<meta[^>]+name=["']description["'][^>]*content=["']([^"']*)["']/i)?.[1] ?? html.match(/<meta[^>]+content=["']([^"']*)["'][^>]*name=["']description["']/i)?.[1] ?? "").trim() || undefined;
  const scripts = html.match(/<script\b[\s\S]*?<\/script>/gi) ?? [];
  const scriptBytes = scripts.reduce((sum, script) => sum + script.length, 0);
  const noscript = (html.match(/<noscript\b[\s\S]*?<\/noscript>/gi) ?? []).join(" ");
  let body = html.match(/<body\b[^>]*>([\s\S]*)<\/body>/i)?.[1] ?? html;
  body = body.replace(/<!--[\s\S]*?-->/g, " ").replace(/<(script|style|noscript|template|svg|iframe|object)\b[\s\S]*?<\/\1>/gi, " ");
  const links: Array<{ url: string; text: string }> = [];
  const seen = new Set<string>();
  let linksTotal = 0;
  for (const match of body.matchAll(/<a\b[^>]*href\s*=\s*["']([^"'#][^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    let url: string;
    try { const parsed = new URL(decodeEntities(match[1]), baseUrl); if (!/^https?:$/.test(parsed.protocol)) continue; parsed.hash = ""; url = parsed.toString(); } catch { continue; }
    if (seen.has(url)) continue;
    seen.add(url);
    linksTotal++;
    if (links.length < (options.maxLinks ?? 200)) links.push({ url, text: decodeEntities(match[2].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim().slice(0, 160) });
  }
  const text = decodeEntities(body
    .replace(/<(br|hr)\b[^>]*>/gi, "\n")
    .replace(/<\/?(p|div|section|article|main|header|footer|aside|nav|ul|ol|li|h[1-6]|table|tr|td|th|blockquote|pre|figure|figcaption|form|fieldset|legend|label|dl|dt|dd|address|details|summary)\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " "))
    .replace(/[ ​]/g, " ").replace(/[ \t\f\v]+/g, " ").replace(/ *\n[ \n]*/g, "\n").trim();
  const reasons: string[] = [];
  // A short page without scripts is simply short; with scripts the real content may be rendered later.
  if (text.length < 300 && scripts.length > 0) reasons.push(`мало текста без JavaScript (${text.length} символов, скриптов ${scripts.length})`);
  if (/(enable javascript|включите javascript|requires javascript|need to enable javascript|javascript is (disabled|required))/i.test(noscript + " " + text.slice(0, 2000))) reasons.push("страница просит включить JavaScript");
  // An empty mount point (React/Vue/Next/Nuxt/Svelte/Swagger UI…) is filled by a script, even when the page has some static text around it.
  const mount = html.match(/<(div|main|section)\b[^>]*\bid=["']([\w-]*(?:root|app|mount|__next|__nuxt|svelte|swagger-ui|application)[\w-]*)["'][^>]*>\s*<\/\1>/i);
  if (mount) reasons.push(`пустой контейнер #${mount[2]}, его заполняет JavaScript`);
  // A client-side framework with little text: the main content is most likely rendered by scripts.
  const framework = html.match(/data-reactroot|__NEXT_DATA__|window\.__NUXT__|ng-version=|data-v-app|data-server-rendered|react-dom(?:\.production)?(?:\.min)?\.js|vue(?:\.runtime)?(?:\.global)?(?:\.prod)?(?:\.min)?\.js|swagger-ui-bundle|ember(?:\.min)?\.js|svelte-[a-z0-9]{6}/i);
  if (framework && text.length < 2000 && !reasons.length) reasons.push(`клиентский фреймворк (${framework[0].slice(0, 40)}) и мало текста (${text.length} символов)`);
  if (scriptBytes > 200_000 && text.length < 1500) reasons.push("почти весь документ — скрипты");
  return { title, description, text: text.slice(0, maxChars), textChars: text.length, truncated: text.length > maxChars, links, linksTotal, needsBrowser: reasons.length > 0, reasons };
}
