import * as fs from "node:fs";
import * as path from "node:path";

let cachedRoot: string | undefined;

/**
 * Absolute path of the extension root — the directory holding package.json.
 *
 * Must work in both output layouts:
 * - unbundled tsc output (`out/<subdir>/<file>.js`): `__dirname` is `<root>/out/<subdir>`
 * - esbuild bundle (all modules inlined into `out/extension.js`): `__dirname` is `<root>/out`
 *
 * A fixed number of `".."` segments cannot cover both (2 up works unbundled, 1 up
 * bundled — and 2 up bundled would escape the extension entirely). Walking up to
 * the nearest package.json is correct for any depth, so that is what we do.
 */
export function getExtensionRoot(): string {
  if (cachedRoot) {
    return cachedRoot;
  }
  let dir = __dirname;
  for (let i = 0; i < 5; i += 1) {
    if (fs.existsSync(path.join(dir, "package.json"))) {
      cachedRoot = dir;
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      break;
    }
    dir = parent;
  }
  // Unreachable in any real install; keeps the legacy unbundled behavior as a
  // fallback so callers never receive an undefined root.
  return path.join(__dirname, "..", "..");
}
