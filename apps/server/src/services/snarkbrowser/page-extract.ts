/**
 * In-page extractor for SnarkBrowser. Plain JavaScript in a string on purpose: Playwright serialises functions by
 * `toString()`, and the tsx/esbuild transform injects helpers (`__name`) that do not exist inside the page.
 * The expression takes one options object and returns compact, model-friendly data — never raw HTML.
 * It reads the DOM only; the single write is a `data-snarkbrowser-field` marker on form controls so that the
 * service can open custom dropdowns by index.
 */

export type ExtractOptions = {
  text?: boolean;
  links?: boolean;
  outline?: boolean;
  form?: boolean;
  maxChars?: number;
  maxLinks?: number;
  maxOutlineNodes?: number;
  selector?: string;
};

export type FormField = {
  index: number;
  kind: string;
  label: string;
  required: boolean;
  description?: string;
  textBefore?: string;
  placeholder?: string;
  name?: string;
  options?: Array<{ label: string; value?: string; selected?: boolean; disabled?: boolean }>;
  multiple?: boolean;
  accept?: string;
  constraints?: Record<string, string | number>;
  optionsHidden?: boolean;
};

export type ExtractedForm = {
  title: string;
  description: string;
  fields: FormField[];
  buttons: Array<{ text: string; role: "submit" | "next" | "back" | "other"; disabled: boolean }>;
  fileRequirements: string[];
  closingText?: string;
  hasFormElement: boolean;
};

export type PageExtract = {
  url: string;
  title: string;
  lang?: string;
  meta: { description?: string; canonical?: string; ogTitle?: string; ogDescription?: string; robots?: string };
  headings: Array<{ level: number; text: string }>;
  text?: string;
  textChars: number;
  textTruncated?: boolean;
  textRoot?: string;
  links?: Array<{ url: string; text: string; sameSite: boolean }>;
  linksTotal?: number;
  outline?: string;
  form?: ExtractedForm | null;
  signals: { captcha?: string; loginWall?: boolean; jsRequired?: boolean; bodyChars: number; scripts: number; iframes: number; images: number; links: number };
};

export const PAGE_EXTRACT_SOURCE = String.raw`(opts) => {
  const maxChars = opts.maxChars || 20000;
  const clean = s => String(s || '').replace(/[ ㅤ​⠀]/g, ' ').replace(/[ \t\f\v]+/g, ' ').replace(/ *\n[ \n]*/g, '\n').trim();
  const oneLine = s => clean(s).replace(/\n+/g, ' ');
  const textOf = el => el ? clean(el.innerText !== undefined ? el.innerText : el.textContent) : '';
  const visible = el => {
    if (!el || !(el instanceof Element)) return false;
    if (el.closest('[hidden]')) return false;
    if (typeof el.checkVisibility === 'function') return el.checkVisibility({ visibilityProperty: true });
    const r = el.getBoundingClientRect(); return r.width > 0 || r.height > 0;
  };
  const scope = opts.selector ? document.querySelector(opts.selector) : null;
  if (opts.selector && !scope) return { error: 'selector_not_found' };
  const body = scope || document.body || document.documentElement;
  const meta = name => { const m = document.querySelector('meta[name="' + name + '"], meta[property="' + name + '"]'); return m ? oneLine(m.getAttribute('content')).slice(0, 600) : undefined; };
  const canonical = document.querySelector('link[rel="canonical"]');
  const out = {
    url: location.href, title: oneLine(document.title).slice(0, 300), lang: document.documentElement.lang || undefined,
    meta: { description: meta('description'), canonical: canonical ? canonical.href : undefined, ogTitle: meta('og:title'), ogDescription: meta('og:description'), robots: meta('robots') },
    headings: [], textChars: 0,
    signals: { bodyChars: 0, scripts: document.scripts.length, iframes: document.querySelectorAll('iframe').length, images: document.images.length, links: body.querySelectorAll('a[href]').length }
  };
  for (const h of body.querySelectorAll('h1,h2,h3,h4,h5,h6,[role="heading"]')) {
    if (out.headings.length >= 80) break;
    if (!visible(h)) continue;
    const t = oneLine(textOf(h)).slice(0, 200); if (!t) continue;
    const level = /^H[1-6]$/.test(h.tagName) ? Number(h.tagName[1]) : Number(h.getAttribute('aria-level') || 2);
    out.headings.push({ level, text: t });
  }
  const bodyText = textOf(body);
  out.signals.bodyChars = bodyText.length;
  const low = (bodyText.slice(0, 4000) + ' ' + document.title).toLowerCase();
  const captcha = document.querySelector('iframe[src*="captcha"], iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="challenges.cloudflare"], .smart-captcha, #captcha, [class*="CheckboxCaptcha"], [class*="AdvancedCaptcha"], form[action*="captcha"]');
  if (captcha) out.signals.captcha = 'элемент капчи на странице';
  else if (/(я не робот|i'?m not a robot|подтвердите, что запросы отправляли вы|verify you are human|checking your browser|just a moment\.\.\.|attention required|access denied|доступ ограничен|подозрительн[а-я]+ трафик|unusual traffic)/i.test(low)) out.signals.captcha = 'текст проверки на робота или ограничения доступа';
  out.signals.loginWall = !!document.querySelector('input[type="password"]') && bodyText.length < 3000;
  const nos = Array.from(document.querySelectorAll('noscript')).map(n => n.textContent || '').join(' ');
  out.signals.jsRequired = /(enable javascript|включите javascript|requires javascript|javascript is (disabled|required))/i.test(low + ' ' + nos) && bodyText.length < 800;

  if (opts.text) {
    let root = body;
    if (!scope) {
      const main = document.querySelector('main, [role="main"], article');
      if (main && visible(main) && textOf(main).length >= Math.min(400, bodyText.length * 0.4)) root = main;
    }
    out.textRoot = root === body ? (scope ? opts.selector : 'body') : root.tagName.toLowerCase() + (root.id ? '#' + root.id : '');
    const t = root === body ? bodyText : textOf(root);
    out.textChars = t.length;
    out.text = t.length > maxChars ? t.slice(0, maxChars) : t;
    if (t.length > maxChars) out.textTruncated = true;
  } else out.textChars = bodyText.length;

  if (opts.links) {
    const seen = new Set(); const links = []; let total = 0;
    const site = location.hostname.split('.').slice(-2).join('.');
    for (const a of body.querySelectorAll('a[href]')) {
      let href; try { href = new URL(a.getAttribute('href'), location.href); } catch (e) { continue; }
      if (href.protocol !== 'http:' && href.protocol !== 'https:') continue;
      href.hash = '';
      const key = href.href; if (seen.has(key)) continue; seen.add(key); total++;
      if (links.length >= (opts.maxLinks || 200)) continue;
      links.push({ url: key, text: oneLine(textOf(a) || a.getAttribute('aria-label') || a.title || (a.querySelector('img') ? (a.querySelector('img').alt || '') : '')).slice(0, 160), sameSite: href.hostname === site || href.hostname.endsWith('.' + site) });
    }
    out.links = links; out.linksTotal = total;
  }

  if (opts.outline) {
    const SKIP = /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|SVG|PATH|META|LINK|HEAD|BR|WBR)$/;
    const lines = []; let count = 0; const limit = opts.maxOutlineNodes || 400;
    const label = el => {
      let s = el.tagName.toLowerCase();
      if (el.id && el.id.length < 50) s += '#' + el.id;
      const cls = (typeof el.className === 'string' ? el.className : '').split(/\s+/).filter(c => c && c.length < 40).slice(0, 2);
      if (cls.length) s += '.' + cls.join('.');
      const role = el.getAttribute('role'); if (role) s += ' [role=' + role + ']';
      const al = el.getAttribute('aria-label'); if (al) s += ' [aria-label="' + oneLine(al).slice(0, 60) + '"]';
      if (el.tagName === 'A' && el.getAttribute('href')) s += ' →' + String(el.getAttribute('href')).slice(0, 100);
      if (el.tagName === 'INPUT') s += ' type=' + (el.getAttribute('type') || 'text') + (el.name ? ' name=' + el.name : '');
      if (el.tagName === 'IMG') s += ' alt="' + oneLine(el.alt).slice(0, 60) + '"';
      return s;
    };
    const own = el => oneLine(Array.from(el.childNodes).filter(n => n.nodeType === 3).map(n => n.textContent).join(' ')).slice(0, 100);
    const walk = (el, depth) => {
      if (count >= limit || depth > 14) return;
      if (SKIP.test(el.tagName) || !visible(el)) return;
      let node = el, chain = label(el);
      // Collapse wrapper chains (div > div > span) with no own text into one line.
      while (node.children.length === 1 && !own(node) && !SKIP.test(node.children[0].tagName)) { node = node.children[0]; chain += ' > ' + label(node); }
      count++;
      const text = own(node);
      lines.push('  '.repeat(depth) + chain + (text ? ' "' + text + '"' : '') + (node.children.length > 1 ? ' (' + node.children.length + ')' : ''));
      for (const child of node.children) walk(child, depth + 1);
    };
    walk(body, 0);
    out.outline = lines.join('\n') + (count >= limit ? '\n… (обрезано на ' + limit + ' узлах)' : '');
  }

  if (opts.form) out.form = extractForm(body);
  return out;

  function extractForm(base) {
    const REQ = /(^|\s)\*(?=\s|$)|обязательное поле|обязательный вопрос|обязательно для заполнения|required field|\(required\)|^required$/gi;
    const strip = s => oneLine(String(s || '').replace(REQ, ' ')).replace(/^\*\s*|\s*\*$/g, '').trim();
    const hasReq = s => { REQ.lastIndex = 0; const r = REQ.test(String(s || '')); REQ.lastIndex = 0; return r; };
    const SEL = 'input, textarea, select, [contenteditable="true"], [role="textbox"], [role="combobox"], [role="listbox"], [role="radiogroup"], [role="checkbox"], [role="radio"], [role="switch"], [role="spinbutton"], [role="slider"]';
    const controls = [];
    for (const el of base.querySelectorAll(SEL)) {
      const tag = el.tagName; const type = (el.getAttribute('type') || '').toLowerCase();
      if (tag === 'INPUT' && /^(hidden|submit|button|reset|image|search)$/.test(type)) continue;
      if (el.closest('header, nav, footer, [role="search"], [role="banner"], [role="contentinfo"], [role="navigation"]')) continue;
      const custom = tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT';
      // A native control inside a custom role element, or a custom role element wrapping a native one, is one field.
      if (custom && el.querySelector('input:not([type="hidden"]), textarea, select')) continue;
      if (el.getAttribute('role') === 'radiogroup') continue; // grouped below via its radios
      const hiddenOk = type === 'file' || type === 'radio' || type === 'checkbox';
      if (!visible(el) && !(hiddenOk && el.closest('label, [role="radiogroup"], fieldset') && visible(el.closest('label, [role="radiogroup"], fieldset') || el.parentElement))) {
        if (!(type === 'file')) continue;
      }
      controls.push(el);
    }
    if (!controls.length) return null;
    const byId = id => { try { return document.getElementById(id); } catch (e) { return null; } };
    const labelled = el => (el.getAttribute('aria-labelledby') || '').split(/\s+/).map(byId).filter(Boolean);
    const described = el => (el.getAttribute('aria-describedby') || '').split(/\s+/).map(byId).filter(Boolean);
    const consumed = new Set();
    // Group radios/checkboxes that share a name or a group container.
    const groups = []; const groupKey = new Map();
    for (const el of controls) {
      const type = (el.getAttribute('type') || '').toLowerCase(); const role = el.getAttribute('role');
      const choice = type === 'radio' || type === 'checkbox' || role === 'radio' || role === 'checkbox';
      if (choice) {
        const container = el.closest('[role="radiogroup"], [role="group"], fieldset');
        const realKey = container || el.name ? (container ? container : 'name:' + el.name + ':' + type) : null;
        if (realKey && groupKey.has(realKey)) { groupKey.get(realKey).members.push(el); continue; }
        const g = { kind: type === 'radio' || role === 'radio' ? 'radio' : 'checkbox', members: [el], container };
        if (realKey) groupKey.set(realKey, g);
        groups.push(g);
      } else groups.push({ kind: null, members: [el], container: null });
    }
    const allControls = controls;
    const containsOther = (node, own) => allControls.some(c => !own.includes(c) && node.contains(c));
    const fields = [];
    groups.forEach((g, index) => {
      const first = g.members[0];
      const tag = first.tagName; const type = (first.getAttribute('type') || '').toLowerCase(); const role = first.getAttribute('role');
      let kind = g.kind || (tag === 'TEXTAREA' ? 'textarea' : tag === 'SELECT' ? (first.multiple ? 'multiselect' : 'select') : tag === 'INPUT' ? (type || 'text') : role || 'text');
      if (first.getAttribute('contenteditable') === 'true' && !role) kind = 'richtext';
      if (g.kind === 'checkbox' && g.members.length === 1) kind = 'checkbox';
      else if (g.kind === 'checkbox') kind = 'checkboxes';
      // Question container: climb while the parent holds no other field.
      let box = g.container || first;
      while (box.parentElement && box.parentElement !== base && !containsOther(box.parentElement, g.members)) box = box.parentElement;
      for (const m of g.members) m.setAttribute('data-snarkbrowser-field', String(index));
      const labelEls = [];
      const groupLabelSource = g.container || (g.members.length > 1 ? null : first);
      if (groupLabelSource) labelEls.push(...labelled(groupLabelSource));
      if (!labelEls.length && g.container) { const legend = g.container.querySelector('legend'); if (legend) labelEls.push(legend); }
      if (!labelEls.length && g.members.length === 1 && g.kind === null) {
        if (first.id) { const l = document.querySelector('label[for="' + CSS.escape(first.id) + '"]'); if (l) labelEls.push(l); }
        if (!labelEls.length && first.closest('label')) labelEls.push(first.closest('label'));
      }
      let rawLabel = labelEls.map(textOf).join(' ');
      labelEls.forEach(l => consumed.add(l));
      if (!rawLabel) rawLabel = (g.container || first).getAttribute('aria-label') || '';
      const placeholder = oneLine(first.getAttribute('placeholder') || '');
      const descEls = (g.container ? described(g.container) : []).concat(described(first)).filter(d => !labelEls.includes(d));
      descEls.forEach(d => consumed.add(d));
      let description = descEls.map(textOf).filter(Boolean).join('\n');
      const options = [];
      if (g.kind) {
        for (const m of g.members) {
          let ol = '';
          if (m.id) { const l = document.querySelector('label[for="' + CSS.escape(m.id) + '"]'); if (l) { ol = textOf(l); consumed.add(l); } }
          if (!ol && m.closest('label')) { ol = textOf(m.closest('label')); consumed.add(m.closest('label')); }
          if (!ol) ol = labelled(m).map(textOf).join(' ') || m.getAttribute('aria-label') || textOf(m) || m.value || '';
          options.push({ label: oneLine(ol).slice(0, 300), value: m.value && m.value !== 'on' ? String(m.value).slice(0, 120) : undefined, selected: m.checked || m.getAttribute('aria-checked') === 'true' || undefined, disabled: m.disabled || m.getAttribute('aria-disabled') === 'true' || undefined });
        }
      } else if (tag === 'SELECT') {
        for (const o of first.options) options.push({ label: oneLine(o.text).slice(0, 300), value: o.value ? String(o.value).slice(0, 120) : undefined, selected: o.selected || undefined, disabled: o.disabled || undefined });
      } else if (role === 'listbox' || role === 'combobox' || first.getAttribute('aria-haspopup') === 'listbox') {
        const ids = (first.getAttribute('aria-controls') || first.getAttribute('aria-owns') || '').split(/\s+/).map(byId).filter(Boolean);
        const pool = ids.length ? ids : role === 'listbox' ? [first] : [];
        for (const p of pool) for (const o of p.querySelectorAll('[role="option"]')) options.push({ label: oneLine(textOf(o)).slice(0, 300), selected: o.getAttribute('aria-selected') === 'true' || undefined, disabled: o.getAttribute('aria-disabled') === 'true' || undefined });
      }
      // Fallback label: the container text without the options and description.
      if (!oneLine(rawLabel)) {
        let t = textOf(box);
        for (const o of options) t = t.split(o.label).join(' ');
        if (description) t = t.split(description).join(' ');
        rawLabel = clean(t).split('\n').map(s => s.trim()).filter(Boolean)[0] || placeholder || first.name || '';
      }
      const required = !!(first.required || first.getAttribute('aria-required') === 'true' || (g.container && g.container.getAttribute('aria-required') === 'true') || g.members.some(m => m.required) || hasReq(rawLabel) || (box.querySelector('[class*="equired"], [class*="mandatory"]') && /\*/.test(textOf(box.querySelector('[class*="equired"], [class*="mandatory"]')) || '*')));
      description = clean(description.split('\n').map(strip).filter(Boolean).join('\n'));
      const constraints = {};
      for (const a of ['maxlength', 'minlength', 'pattern', 'min', 'max', 'step', 'inputmode', 'autocomplete']) { const v = first.getAttribute(a); if (v !== null && v !== '') constraints[a] = /^\d+$/.test(v) ? Number(v) : v.slice(0, 120); }
      const field = { index, kind, label: strip(rawLabel).slice(0, 500), required };
      if (description) field.description = description.slice(0, 1500);
      if (placeholder && placeholder.trim() && placeholder !== field.label) field.placeholder = placeholder.slice(0, 200);
      if (first.name) field.name = String(first.name).slice(0, 120);
      if (options.length) field.options = options;
      if (type === 'file') { field.accept = first.getAttribute('accept') || undefined; field.multiple = first.multiple || undefined; }
      if (tag === 'SELECT' && first.multiple) field.multiple = true;
      if ((role === 'combobox' || first.getAttribute('aria-haspopup') === 'listbox') && !options.length) field.optionsHidden = true;
      if (Object.keys(constraints).length) field.constraints = constraints;
      field._box = box;
      fields.push(field);
    });
    // Form root: common ancestor of all questions, widened while the extra text stays small and chrome-free.
    let root = fields[0]._box;
    while (!fields.every(f => root.contains(f._box)) && root.parentElement) root = root.parentElement;
    const chrome = 'header, footer, nav, [role="banner"], [role="contentinfo"], [role="navigation"]';
    while (root.parentElement && root.parentElement !== document.body && root.parentElement !== document.documentElement) {
      const parent = root.parentElement;
      const extra = textOf(parent).length - textOf(root).length;
      if (parent.querySelector(chrome) || extra > 3000) break;
      root = parent;
    }
    // Ordered free text between questions.
    const boxes = new Map(fields.map(f => [f._box, f]));
    const chunks = []; let current = { before: null, parts: [] };
    const flush = f => { chunks.push({ field: f, text: clean(current.parts.join('\n')) }); current = { parts: [] }; };
    const walk = node => {
      if (node.nodeType === 3) { const t = oneLine(node.textContent); if (t) current.parts.push(t); return; }
      if (node.nodeType !== 1) return;
      const el = node;
      if (/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|SVG|BUTTON|A)$/.test(el.tagName) || el.getAttribute('role') === 'button') return;
      if (consumed.has(el) || !visible(el)) return;
      if (boxes.has(el)) { flush(boxes.get(el)); return; }
      if (fields.some(f => el.contains(f._box))) { for (const child of el.childNodes) walk(child); return; }
      // Buttons and links are not description text: read such a container child by child.
      if (el.querySelector('button, a[href], [role="button"]')) { for (const child of el.childNodes) walk(child); return; }
      const t = textOf(el); if (t) current.parts.push(t);
    };
    walk(root);
    const tail = clean(current.parts.join('\n'));
    let title = '';
    const h1 = root.querySelector('h1') || document.querySelector('main h1, h1');
    if (h1 && visible(h1)) title = oneLine(textOf(h1));
    if (!title) title = oneLine(document.title);
    let description = '';
    chunks.forEach((c, i) => {
      let t = c.text;
      if (title) t = clean(t.split('\n').filter(line => oneLine(line) !== title).join('\n'));
      if (i === 0) description = t; else if (t) c.field.textBefore = t.slice(0, 3000);
    });
    const buttons = [];
    for (const b of root.querySelectorAll('button, input[type="submit"], input[type="button"], [role="button"]')) {
      if (!visible(b) || b.closest('header, nav, footer')) continue;
      const t = oneLine(textOf(b) || b.value || b.getAttribute('aria-label') || '').slice(0, 80); if (!t) continue;
      const kindOf = /^(далее|дальше|следующ|продолжить|вперёд|вперед|next|continue|forward)/i.test(t) ? 'next' : /^(назад|back|previous|предыдущ)/i.test(t) ? 'back' : (b.type === 'submit' || /(отправ|submit|send|оплат|купить|заказ|войти|регистр|подтверд|sign|log ?in|pay|buy|order|apply|подать|сохранить|save)/i.test(t)) ? 'submit' : 'other';
      if (!buttons.some(x => x.text === t)) buttons.push({ text: t, role: kindOf, disabled: b.disabled || b.getAttribute('aria-disabled') === 'true' });
    }
    const FILEISH = /\b(png|jpe?g|gif|webp|heic|tiff?|bmp|svg|psd|mp4|mov|avi|mkv|webm|mp3|wav|pdf|docx?|xlsx?|pptx?|zip|rar|7z)\b|\d+[.,]?\d*\s?(кб|мб|гб|kb|mb|gb)\b|(файл|загруз|upload|attach|прикреп|секунд|минут|разрешени|формат)/i;
    const reqLines = [];
    for (const t of [description, ...fields.map(f => [f.textBefore, f.label, f.description].filter(Boolean).join('\n'))]) for (const line of String(t || '').split('\n')) { const l = oneLine(line); if (l && FILEISH.test(l) && !reqLines.includes(l)) reqLines.push(l.slice(0, 400)); }
    for (const f of fields) if (f.kind === 'file') reqLines.push('Поле «' + f.label + '»: загрузка файла' + (f.accept ? ', типы ' + f.accept : '') + (f.multiple ? ', можно несколько' : ''));
    fields.forEach(f => delete f._box);
    return { title, description: description.slice(0, 6000), closingText: tail ? tail.slice(0, 2000) : undefined, fields, buttons, fileRequirements: reqLines.slice(0, 30), hasFormElement: !!root.closest('form') || !!root.querySelector('form') };
  }
}`;

/** Expression for `page.evaluate`/`frame.evaluate`. */
export function extractExpression(options: ExtractOptions): string {
  return `(${PAGE_EXTRACT_SOURCE})(${JSON.stringify(options)})`;
}
