import { chmodSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";

const pkgRoot = join(import.meta.dirname, "..");

const bundles = [
  { entry: "cli.js", outfile: "agent-resume-mcp.cjs" },
  { entry: "hookCli.js", outfile: "agent-resume-hook.cjs" }
];

for (const { entry, outfile } of bundles) {
  const outPath = join(pkgRoot, "dist", outfile);
  await build({
    entryPoints: [join(pkgRoot, "dist", entry)],
    bundle: true,
    platform: "node",
    target: "node22",
    format: "cjs",
    minify: true,
    banner: entry === "hookCli.js" ? { js: "process.emitWarning = () => {};" } : undefined,
    outfile: outPath
  });
  chmodSync(outPath, 0o755);
}
