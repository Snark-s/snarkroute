import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { nearestProjectImages } from "./service";

let root: string;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "project-images-"));
  for (const dir of ["a/b/c/d/e/f/g", "node_modules/x", ".git", "архив"]) await mkdir(join(root, dir), { recursive: true });
  for (const file of ["обложка.png", "a/one.JPG", "a/b/c/d/e/f/deep.png", "a/b/c/d/e/f/g/deeper.png", "node_modules/x/icon.png", ".git/x.png", "a/текст.md"]) await writeFile(join(root, file), "x");
  await Promise.all(Array.from({ length: 60 }, (_, index) => writeFile(join(root, "архив", `кадр-${index}.png`), "x")));
});
afterAll(async () => { await rm(root, { recursive: true, force: true, maxRetries: 5 }); });
it("finds the nearest pictures and leaves service folders and great depth alone", async () => {
  const names = (await nearestProjectImages(root)).map(path => basename(path));
  expect(names).toEqual(expect.arrayContaining(["обложка.png", "one.JPG", "deep.png", "кадр-59.png"])); expect(names).toHaveLength(63);
});
it("stops at the limit of entries and pictures, keeping what is closest to the root", async () => {
  expect(await nearestProjectImages(root, { entries: 1e6, images: 5, depth: 6 })).toHaveLength(5);
  const few = await nearestProjectImages(root, { entries: 20, images: 1000, depth: 6 }); expect(few.length).toBeLessThan(20); expect(few.map(path => basename(path))).toContain("обложка.png");
  expect((await nearestProjectImages(root, { entries: 1e6, images: 1000, depth: 0 })).map(path => basename(path))).toEqual(["обложка.png"]); expect(await nearestProjectImages(join(root, "нет"))).toEqual([]);
});
