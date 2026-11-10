import { cp, mkdir, readFile, writeFile, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { resolve, join, relative, isAbsolute } from "node:path";
import { repoRoot } from "../src/server-paths";
const version = "0.6.0", expected = "b89b296f8fa801e9b8171e930a1e400f2f52b5f8e005b1916cad0ed049ed55f1";
const source = resolve(process.argv[2] ?? join(repoRoot, "research/mirage-tesseract-2026-11-09/tool/public-cli/0.6.0-x86_64"));
const home = resolve(process.env.TESSERACT_HOME ?? join(repoRoot, "apps/server/data/tesseract"));
const skills=resolve(process.argv[3]??join(repoRoot,"research/mirage-tesseract-2026-11-09/skills"));
for(const name of ["tesseract-3d","tesseract-video"])await stat(join(skills,name,"SKILL.md"));
const hash = (b: Buffer) => createHash("sha256").update(b).digest("hex");
if (hash(await readFile(join(source, "bin/tsrct.exe"))) !== expected)
    throw new Error("Source CLI does not match the verified official 0.6.0 binary");
const manifest = JSON.parse(await readFile(join(source, "manifest.json"), "utf8"));
if (manifest.version !== version)
    throw new Error("Wrong release manifest");
for (const line of (await readFile(join(source, "CHECKSUMS.sha256"), "utf8")).trim().split(/\r?\n/)) {
    const match = line.match(/^([a-f0-9]{64})\s+(.+)$/);
    if (!match)
        throw new Error("Invalid checksums file");
    const file = resolve(source, match[2].replace(/\\/g, "/")), rel = relative(source, file);
    if (rel.startsWith("..") || isAbsolute(rel) || hash(await readFile(file)) !== match[1])
        throw new Error(`Invalid release file: ${match[2]}`);
}
await mkdir(home, { recursive: true });
try {
    await stat(join(home, "runtime"));
    throw new Error("Runtime already exists; installation does not overwrite an active runtime");
}
catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT")
        throw e;
}
await cp(source, join(home, "runtime"), { recursive: true, force: false, errorOnExist: true });
for(const name of ["tesseract-3d","tesseract-video"])await cp(join(skills,name),join(home,"skills",name),{recursive:true,force:false,errorOnExist:true});
await writeFile(join(home, "install.json"), JSON.stringify({ version, sha256: expected, source, sourceCommit: manifest.sourceCommit, installedAt: new Date().toISOString(), license: "runtime/TERMS.md", thirdPartyNotices: "runtime/THIRD_PARTY_NOTICES.md" }, null, 2));
console.log(JSON.stringify({ installed: true, version, home, sha256: expected }));
