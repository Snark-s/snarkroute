import { describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { registerManifestationRoutes } from "./manifestation";
vi.mock("../agent-ops", () => ({ agentOpsInstance: async () => ({}) }));
vi.mock("./agent-ops", () => ({ resolveHttpIdentity: (_ops: unknown, request: any) => request.headers?.["x-test-owner"] === "yes" ? { kind: "owner" } : { kind: "mcp" } }));
vi.mock("./after-effects", () => ({ isLoopbackAddress: (value: string) => value === "127.0.0.1", isLoopbackHost: (value: string) => value === "localhost" }));
import { decodeMedia, expected, feedMaterials, materialInput, MAX_MEDIA_BYTES, readManifestation, safeMediaFilename, type ManifestationData, type ManifestationMaterial } from "./manifestation";
const material = (id: string, status: "draft" | "ready" | "archived", allowInFeeds: boolean, tags: string[], categories = ["other"] as string[]) => ({ id, title: id, kind: "article" as const, body: "text", tags, categories, status, allowInFeeds, media: [], version: 1, createdAt: "", updatedAt: "" });
const feed = (overrides: Partial<ManifestationData["feeds"][number]> = {}) => ({ id: "f", title: "", description: "", allTags: [], anyTags: [], excludeTags: [], categories: [], kinds: [], itemIds: [], excludedItemIds: [], archived: false, version: 1, createdAt: "", updatedAt: "", ...overrides });
describe("manifestation feeds", () => {
  it("only includes ready, explicitly allowed materials and applies rules", () => { const data: ManifestationData = { version: 2, materials: [material("ready", "ready", true, ["победы"], ["festivals"]), material("draft", "draft", true, ["победы"]), material("closed", "ready", false, ["победы"])], feeds: [] }; expect(feedMaterials(data, feed({ allTags: ["победы"], categories: ["festivals"] })).map(x => x.id)).toEqual(["ready"]); });
  it("supports exclusions, explicit selection, and archived feeds", () => { const data: ManifestationData = { version: 2, materials: [material("a", "ready", true, ["этюды"]), material("b", "ready", true, ["этюды", "private"])], feeds: [] }; expect(feedMaterials(data, feed({ anyTags: ["этюды"], excludeTags: ["private"], itemIds: ["a", "b"] })).map(x => x.id)).toEqual(["a"]); expect(feedMaterials(data, feed({ archived: true }))).toEqual([]); });
  it("keeps the declared upload ceiling", () => expect(MAX_MEDIA_BYTES).toBe(64 * 1024 * 1024));
  it("preserves date and project when a partial edit omits them", () => {
    const existing = { ...material("m", "ready", true, ["этюды"]), eventDate: "2026-12-26", projectId: "book" } as ManifestationMaterial;
    expect(materialInput({ title: "new title", body: "new text" }, existing)).toMatchObject({ eventDate: "2026-12-26", projectId: "book", tags: ["этюды"], categories: ["other"] });
  });
  it("allows a media-only edit to retain the existing material", () => {
    const existing = { ...material("m", "draft", false, []), title: "photo", body: "", media: [{ id: "media-1", filename: "a.jpg", mime: "image/jpeg", size: 1 }] } as ManifestationMaterial;
    expect(materialInput({ title: "photo" }, existing).media).toHaveLength(1);
  });
  it("rejects wrong MIME, malformed base64 and files over the real byte ceiling", () => {
    expect(() => decodeMedia("aGVsbG8=", "text/plain", "photo")).toThrow();
    expect(() => decodeMedia("%%%", "image/png", "photo")).toThrow();
    expect(() => decodeMedia(Buffer.alloc(MAX_MEDIA_BYTES + 1).toString("base64"), "image/png", "photo")).toThrow(/64/);
    expect(decodeMedia("data:image/png;base64,aGVsbG8=", "image/png", "photo")).toEqual(Buffer.from("hello"));
  });
  it("reads custom categories from persisted data and keeps legacy defaults", async () => {
    const directory = await mkdtemp(join(tmpdir(), "manifestation-"));
    const path = join(directory, "content.json");
    await writeFile(path, JSON.stringify({ version: 2, categories: ["my-series"], materials: [], feeds: [] }));
    try { expect((await readManifestation(path)).categories).toEqual(expect.arrayContaining(["my-series", "festivals", "other"])); }
    finally { await rm(directory, { recursive: true, force: true }); }
  });
  it("re-reads CRUD-shaped persisted content after a fresh load", async () => {
    const directory = await mkdtemp(join(tmpdir(), "manifestation-restart-"));
    const path = join(directory, "content.json");
    const saved = { ...material("persisted", "ready", true, ["chapter"], ["book-philosophy"]), version: 2 };
    await writeFile(path, JSON.stringify({ version: 2, categories: ["chapters"], materials: [saved], feeds: [] }));
    try {
      const first = await readManifestation(path);
      const second = await readManifestation(path);
      expect(first.materials[0]).toMatchObject({ id: "persisted", version: 2, status: "ready" });
      expect(second.materials).toEqual(first.materials);
      expect(second.categories).toContain("chapters");
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
  it("rejects a stale concurrent edit version", () => {
    expect(() => expected({ expectedVersion: 1 }, 2)).toThrow("Конфликт версии");
    expect(() => expected({ expectedVersion: 2 }, 2)).not.toThrow();
  });
  it("represents archived materials and feeds as excluded state", () => {
    const archivedMaterial = material("archived", "archived", true, []);
    const data: ManifestationData = { version: 2, materials: [archivedMaterial], feeds: [] };
    expect(feedMaterials(data, feed())).toEqual([]);
    expect({ ...feed(), archived: true }).toMatchObject({ archived: true });
  });
  it("strips path traversal from uploaded filenames", () => {
    expect(safeMediaFilename("..\\secret\\photo.png")).toBe("photo.png");
    expect(safeMediaFilename("../../secret")).toBe("secret");
  });

  it("persists CRUD through routes and serves uploaded media to the owner only", async () => {
    const directory = await mkdtemp(join(tmpdir(), "manifestation-routes-"));
    const previousDataDir = process.env.SNARKROUTE_SERVER_DATA_DIR;
    process.env.SNARKROUTE_SERVER_DATA_DIR = directory;
    const app = Fastify();
    registerManifestationRoutes(app);
    await app.ready();
    const ownerHeaders = { host: "localhost", "x-test-owner": "yes" };
    const payload = { title: "Festival victory", kind: "photo", body: "A photo from the festival", status: "ready", allowInFeeds: true, tags: ["victory"], categories: ["festivals"] };
    try {
      const created = await app.inject({ method: "POST", url: "/api/workshop/manifestation/materials", headers: ownerHeaders, payload });
      expect(created.statusCode).toBe(201);
      const material = created.json().material;
      const edited = await app.inject({ method: "PUT", url: `/api/workshop/manifestation/materials/${material.id}`, headers: ownerHeaders, payload: { expectedVersion: 1, title: "Festival victory edited", body: payload.body, kind: "photo", status: "ready", allowInFeeds: true, tags: payload.tags, categories: payload.categories } });
      expect(edited.statusCode).toBe(200);
      const media = await app.inject({ method: "POST", url: `/api/workshop/manifestation/materials/${material.id}/media`, headers: ownerHeaders, payload: { expectedVersion: 2, filename: "../../victory.png", mime: "image/png", data: Buffer.from("image-bytes").toString("base64") } });
      expect(media.statusCode).toBe(200);
      expect(media.json().media.filename).toBe("victory.png");
      const mediaId = media.json().media.id;
      const served = await app.inject({ method: "GET", url: `/api/workshop/manifestation/media/${mediaId}`, headers: ownerHeaders });
      expect(served.statusCode).toBe(200);
      expect(served.headers["content-type"]).toContain("image/png");
      expect(served.body).toBe("image-bytes");
      const denied = await app.inject({ method: "GET", url: `/api/workshop/manifestation/media/${mediaId}`, headers: { host: "localhost" } });
      expect(denied.statusCode).toBe(403);
      const videoCreated = await app.inject({ method: "POST", url: "/api/workshop/manifestation/materials", headers: ownerHeaders, payload: { title: "Festival short video", kind: "video", body: "A short video from the festival", status: "ready", allowInFeeds: true, categories: ["etudes"] } });
      expect(videoCreated.statusCode).toBe(201);
      const videoMaterial = videoCreated.json().material;
      const uploadedVideo = await app.inject({ method: "POST", url: `/api/workshop/manifestation/materials/${videoMaterial.id}/media`, headers: ownerHeaders, payload: { expectedVersion: 1, filename: "etude.mp4", mime: "video/mp4", data: Buffer.from("video-bytes").toString("base64") } });
      expect(uploadedVideo.statusCode).toBe(200);
      const videoResponse = await app.inject({ method: "GET", url: `/api/workshop/manifestation/media/${uploadedVideo.json().media.id}`, headers: ownerHeaders });
      expect(videoResponse.statusCode).toBe(200);
      expect(videoResponse.headers["content-type"]).toContain("video/mp4");
      expect(videoResponse.body).toBe("video-bytes");
      const listed = await app.inject({ method: "GET", url: "/api/workshop/manifestation", headers: ownerHeaders });
      expect(listed.statusCode).toBe(200);
      expect(listed.json().materials.find((item: ManifestationMaterial) => item.id === material.id)).toMatchObject({ title: "Festival victory edited", version: 3 });
      const archived = await app.inject({ method: "DELETE", url: `/api/workshop/manifestation/materials/${material.id}`, headers: ownerHeaders, payload: { expectedVersion: 3 } });
      expect(archived.statusCode).toBe(200);
      expect(archived.json().material.status).toBe("archived");
      const persisted = JSON.parse(await readFile(join(directory, "manifestation", "content.json"), "utf8"));
      expect(persisted.materials.find((item: ManifestationMaterial) => item.id === material.id)).toMatchObject({ title: "Festival victory edited", status: "archived", version: 4 });
    } finally {
      await app.close();
      if (previousDataDir === undefined) delete process.env.SNARKROUTE_SERVER_DATA_DIR;
      else process.env.SNARKROUTE_SERVER_DATA_DIR = previousDataDir;
      await rm(directory, { recursive: true, force: true });
    }
  });
});
