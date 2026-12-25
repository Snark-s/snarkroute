import { createHash, webcrypto } from "node:crypto";

/**
 * D-37: one 32-byte key shared by the Workshop and the owner's phone. Everything that passes through the hosting is
 * AES-256-GCM ciphertext; the hosting knows only the hashes of two passes derived from the same key.
 * The page (deploy/pult/app.js) repeats these few lines for the browser: change them together.
 */
type Aes = Awaited<ReturnType<typeof webcrypto.subtle.deriveKey>>;
export type PultKeys = { aes: Aes; client: string; agent: string };
const text = new TextEncoder();
const KEY = /^[A-Za-z0-9_-]{43}$/;

export const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
export const newPultKey = () => Buffer.from(webcrypto.getRandomValues(new Uint8Array(32))).toString("base64url");

export async function pultKeys(key: string): Promise<PultKeys> {
  if (!KEY.test(key)) throw new Error("Ключ пульта повреждён: выпустите новую ссылку.");
  const base = await webcrypto.subtle.importKey("raw", Buffer.from(key, "base64url"), "HKDF", false, ["deriveBits", "deriveKey"]);
  const params = (info: string) => ({ name: "HKDF", hash: "SHA-256", salt: text.encode("snark-pult-v1"), info: text.encode(info) });
  const pass = async (info: string) => Buffer.from(await webcrypto.subtle.deriveBits(params(info), base, 256)).toString("hex");
  return { aes: await webcrypto.subtle.deriveKey(params("enc"), base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]),
    client: await pass("client"), agent: await pass("agent") };
}

export async function seal(keys: PultKeys, value: unknown, aad: string): Promise<string> {
  const iv = webcrypto.getRandomValues(new Uint8Array(12));
  const data = await webcrypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: text.encode(aad) }, keys.aes, text.encode(JSON.stringify(value)));
  return Buffer.concat([iv, Buffer.from(data)]).toString("base64url");
}

export async function open(keys: PultKeys, blob: string, aad: string): Promise<unknown> {
  const all = Buffer.from(blob, "base64url");
  const data = await webcrypto.subtle.decrypt({ name: "AES-GCM", iv: all.subarray(0, 12), additionalData: text.encode(aad) }, keys.aes, all.subarray(12));
  return JSON.parse(Buffer.from(data).toString("utf8"));
}
