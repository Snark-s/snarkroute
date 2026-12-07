import { mkdtemp, readFile, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SessionStore, type Session } from "./sessions";

describe.skipIf(process.platform !== "win32")("SnarkBrowser Windows DPAPI store", () => {
  it("saves opaque state, rejects an old revision and invalidates or forgets the session", async () => {
    const directory = await mkdtemp(join(tmpdir(), "snarkbrowser-dpapi-"));
    try {
      const store = new SessionStore(directory);
      const meta: Session = { id: randomUUID(), revision: randomUUID(), host: "forms.example.com", account: "Тестовый аккаунт",
        loginUrl: "https://forms.example.com/edit", signedInAt: new Date().toISOString(), version: 1, status: "active" };
      const synthetic = "fixture-value-no-credentials";
      const state = {
        cookies: [{ name: "sid", value: synthetic, domain: ".example.com", path: "/", expires: -1,
          httpOnly: true, secure: true, sameSite: "Lax" as const }],
        origins: [{ origin: "https://forms.example.com", localStorage: [{ name: "test", value: synthetic }] }],
      };
      await store.save(meta, state);
      expect(await readFile(join(store.directory, meta.id + ".bin"), "utf8")).not.toContain(synthetic);
      expect(await readFile(join(store.directory, meta.id + ".json"), "utf8")).not.toContain(synthetic);
      expect((await store.load(meta.id)).state).toMatchObject({ cookies: [{ domain: "forms.example.com", value: synthetic }] });
      await expect(store.save(meta, state, randomUUID())).rejects.toMatchObject({ code: "session_write_failed" });
      await store.expire(meta);
      await expect(store.load(meta.id)).rejects.toMatchObject({ code: "session_expired" });
      await store.forget(meta.id);
      expect(await store.list()).toEqual([]);
    } finally { await rm(directory, { recursive: true, force: true }); }
  }, 60_000);
});
