import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = path.join(root, "dist");

await mkdir(dist, { recursive: true });

for (const name of [
  "app.js",
  "points.js",
  "label-parser.js",
  "style.css",
  "manifest.webmanifest",
  "sw.js",
  "history.html",
  "rewards.html",
]) {
  await cp(path.join(root, name), path.join(dist, name));
}

await cp(path.join(root, "icons"), path.join(dist, "icons"), {
  recursive: true,
});

for (const name of ["index.html", "history.html", "rewards.html"]) {
  const file = path.join(dist, name);
  const html = await readFile(file, "utf8");
  await writeFile(
    file,
    html.replace(
      /(<link\s+rel="manifest"\s+href=")[^"]+("\s*>)/,
      "$1./manifest.webmanifest$2"
    )
  );
}
