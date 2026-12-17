import { cp, mkdir, rm, stat, writeFile } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const MIGRATION_FILE_RE = /^migrations\/\d{14}_.+\.ts$/;
const APPLICATION_RUNTIME_SOURCE_RE = /^application\/.+\.(?:entity\.json|model\.ts|frame\.ts)$/;
const DIST_EXCLUDED_RE = /(?:^|\/)testing(?:\/|$)|\.test\.(?:js|d\.ts|map)$/;

function toPosixRelative(rootDir, targetPath) {
  return relative(rootDir, targetPath).replaceAll("\\", "/");
}

export function shouldIncludeApiDistPath(distRoot, targetPath, isDirectory) {
  const rel = toPosixRelative(distRoot, targetPath);

  if (rel === "") return true;

  if (DIST_EXCLUDED_RE.test(rel)) return false;

  return isDirectory || !rel.endsWith(".DS_Store");
}

export function shouldIncludeApiSrcPath(srcRoot, targetPath, isDirectory) {
  const rel = toPosixRelative(srcRoot, targetPath);

  if (rel === "") return true;

  if (isDirectory) {
    return rel === "migrations" || rel === "application" || rel.startsWith("application/");
  }

  return MIGRATION_FILE_RE.test(rel) || APPLICATION_RUNTIME_SOURCE_RE.test(rel);
}

async function copyFiltered(sourceDir, targetDir, predicate) {
  await cp(sourceDir, targetDir, {
    recursive: true,
    filter: async (srcPath) => {
      const info = await stat(srcPath);

      return predicate(sourceDir, srcPath, info.isDirectory());
    },
  });
}

export async function copyApiBundle({ apiDir, bundleDir }) {
  const distDir = resolve(apiDir, "dist");
  const webDistDir = resolve(apiDir, "web-dist");
  const srcDir = resolve(apiDir, "src");

  await rm(bundleDir, { recursive: true, force: true });
  await mkdir(resolve(bundleDir, "public"), { recursive: true });
  await writeFile(resolve(bundleDir, ".env"), "");

  await Promise.all([
    copyFiltered(distDir, resolve(bundleDir, "dist"), shouldIncludeApiDistPath),
    cp(webDistDir, resolve(bundleDir, "web-dist"), { recursive: true }),
    copyFiltered(srcDir, resolve(bundleDir, "src"), shouldIncludeApiSrcPath),
  ]);
}

async function main() {
  const cliDir = fileURLToPath(new URL("..", import.meta.url));
  const apiDir = resolve(cliDir, "../api");
  const bundleDir = resolve(cliDir, "bundle");

  await copyApiBundle({ apiDir, bundleDir });
}

const entryPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : null;

if (entryPath === import.meta.url) {
  await main();
}
