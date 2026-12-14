export type DraftFile = { id: string; name: string; size: number };
type Description = Pick<DraftFile, "name" | "size">;
export const formats = ".png,.jpg,.jpeg,.gif,.webp,.wav,.ogg,.mp3,.mp4,.webm,.txt,.md,.json,.csv,.yaml,.yml,.pdf";

export function checkBatch(current: Description[], incoming: Description[]) {
  const all = [...current, ...incoming];
  if (all.length > 12 || all.reduce((sum, file) => sum + file.size, 0) > 8 * 1024 * 1024) {
    throw Error("Можно добавить до 12 файлов общим размером до 8 МиБ. Выберите меньше файлов.");
  }
  const names = new Set<string>();
  for (const { name, size } of all) {
    const key = name.normalize("NFC").toLowerCase();
    if (names.has(key)) throw Error("Повторяется имя файла «" + name + "». Переименуйте или уберите один из файлов.");
    names.add(key);
    if (!size || name.length > 250 || name.split("/").some(part => !part || part.startsWith(".") || part.trim() !== part ||
        /[\\:*?"<>|\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(part)) ||
        !formats.split(",").some(ext => key.endsWith(ext))) {
      throw Error("Не удалось прикрепить «" + name + "». Проверьте размер, имя и формат. Выбор не добавлен.");
    }
  }
}

export function validLinks(raw = "") {
  const urls = raw.split(/\r?\n/).map(s => s.trim()).filter(Boolean).map(value => {
    try {
      const url = new URL(value);
      if (value.length <= 2048 && /^https?:\/\/[^\s\\]+$/i.test(value) && url.hostname && !url.username && !url.password) return url.href;
    } catch { /* validation below */ }
    throw Error("Укажите ссылки HTTP или HTTPS без данных для входа, по одной на строку.");
  });
  const links = [...new Set(urls)];
  if (links.length > 10) throw Error("В одном поручении можно указать до 10 ссылок.");
  return links;
}

// Blobs stay local until the owner submits. Only references go into the existing draft.
async function access(mode: IDBTransactionMode, action: (files: IDBObjectStore) => void) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open("snarkroute.workshop.draft-files", 1);
    req.onupgradeneeded = () => req.result.createObjectStore("files");
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("files", mode);
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? Error("Вложения недоступны в этом браузере."));
      try { action(tx.objectStore("files")); } catch (error) { tx.abort(); reject(error); }
    });
  } finally { db.close(); }
}

export async function remember(current: DraftFile[], files: File[]) {
  const batch = files.map(file => ({ name: file.webkitRelativePath || file.name, size: file.size, id: crypto.randomUUID() }));
  checkBatch(current, batch);
  await access("readwrite", store => batch.forEach((item, index) => store.add(files[index], item.id)));
  return batch;
}

export async function forget(files: DraftFile[] = []) {
  if (files.length) await access("readwrite", store => files.forEach(item => store.delete(item.id)));
}

export async function localFile(item: DraftFile) {
  let result: Blob | undefined;
  await access("readonly", store => {
    const request = store.get(item.id);
    request.onsuccess = () => { result = request.result; };
  });
  if (!result || result.size !== item.size) throw Error("Добавьте заново файл «" + item.name + "» или удалите его из черновика.");
  return result;
}

export async function uploads(files: DraftFile[] = []) {
  checkBatch([], files);
  return Promise.all(files.map(async item => {
    const blob = await localFile(item);
    const data = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(",")[1]);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
    return { name: item.name, data };
  }));
}
