"use strict";

/**
 * Builds .npm-dist/, the folder to publish: exactly what `npm pack` would ship,
 * with the short npm README in place of the repository's. npm has no setting
 * for a separate registry README, so publish this folder, not the root:
 *
 *   node scripts/release/npm-stage.js && npm publish ./.npm-dist --access public
 */
const fs = require("node:fs/promises");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const root = path.resolve(__dirname, "..", "..");

async function stage(outDir = path.join(root, ".npm-dist")) {
  const [{ files }] = JSON.parse(execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
    cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
  }));
  await fs.rm(outDir, { recursive: true, force: true });
  for (const { path: file } of files) {
    const target = path.join(outDir, file);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.copyFile(path.join(root, file), target);
  }
  await fs.copyFile(path.join(root, "docs", "npm", "README.md"), path.join(outDir, "README.md"));
  return outDir;
}

module.exports = { stage };

if (require.main === module) {
  stage().then(
    (dir) => process.stdout.write(`Staged ${dir}\n`),
    (error) => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; },
  );
}
