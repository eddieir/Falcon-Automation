"use strict";

const path = require("node:path");

const PACKAGE_ROOT = path.resolve(__dirname, "..", "..", "..");

/**
 * Where Falcon keeps run state (data/, reports/) and resolves project files.
 * A source checkout uses the repository itself. An installed package lives
 * under node_modules, which is replaced on upgrade and may be read-only, so
 * there the user's working directory is the project.
 */
function projectRoot(packageRoot = PACKAGE_ROOT, cwd = process.cwd()) {
    return packageRoot.split(path.sep).includes("node_modules") ? cwd : packageRoot;
}

module.exports = { projectRoot };
