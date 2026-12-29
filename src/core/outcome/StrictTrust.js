"use strict";

/**
 * What a strict run has to trust before it reads anything else: that the
 * operator signed this exact expectation, and that the code being judged is the
 * committed code. Falcon only ever holds the public key.
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const KEY_ENV = "FALCON_APPROVAL_PUBLIC_KEY";
const CONTEXT = Buffer.from("falcon-expectation-v1\0");
const FALCON_ROOT = path.join(__dirname, "..", "..", "..");
// Ignored folders that hold run output, only at the repository root or the run's own folder.
const OUTPUT_DIRS = ["reports", "data", "allure-results", "allure-report", "test-results", "playwright-report"];
// The only files the contract store writes, inside <store>/<journey>/.
const STORE_FILE = /^[^/]+\/events\.jsonl(\.lock(\.steal)?)?$/;

/** git with no inherited GIT_* overrides and no hook a repository config can plant. */
function git(cwd, args) {
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
    return execFileSync("git", ["-c", "core.fsmonitor=false", ...args], {
        cwd, env, encoding: "utf8", maxBuffer: 8 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"],
    });
}

const inside = (child, parent) => child === parent || child.startsWith(parent + path.sep);

/** @returns {string|null} why the expectation cannot be trusted, or null. */
function checkSignature({ bytes, sigFile, cwd, env = process.env }) {
    const keyPath = env[KEY_ENV];
    if (!keyPath) return `Set ${KEY_ENV} to the public key that signs expectations.`;
    let pem;
    let real;
    try {
        real = fs.realpathSync(path.resolve(cwd, keyPath));
        pem = fs.readFileSync(real, "utf8");
    } catch {
        return "The approval public key could not be read.";
    }
    try {
        if (inside(real, fs.realpathSync(git(cwd, ["rev-parse", "--show-toplevel"]).trim()))) {
            return "The approval public key must be kept outside the repository being judged.";
        }
    } catch {
        return "Strict run refused: the git repository could not be read.";
    }
    let key;
    try {
        // createPublicKey would also accept a private key and derive the public one.
        if (!pem.trimStart().startsWith("-----BEGIN PUBLIC KEY-----")) throw new Error("not public");
        key = crypto.createPublicKey(pem);
        if (key.asymmetricKeyType !== "ed25519") throw new Error("not ed25519");
    } catch {
        return "The approval key must be an Ed25519 public key in PEM form.";
    }
    try {
        if (fs.statSync(sigFile).size > 256) throw new Error("too large");
        const text = fs.readFileSync(sigFile, "utf8").replace(/\r?\n$/, "");
        const signature = Buffer.from(text, "base64");
        if (signature.length !== 64 || signature.toString("base64") !== text) throw new Error("not canonical");
        if (crypto.verify(null, Buffer.concat([CONTEXT, bytes]), key, signature)) return null;
    } catch {
        return "The expectation signature (<expectation>.sig) is missing or unreadable.";
    }
    return "The expectation signature does not match.";
}

/**
 * Reads objects and re-hashes each one, so what comes back is what the name says
 * whatever the object store, replace refs or index claim.
 */
function readObjects(top, names) {
    if (names.length === 0) return [];
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
    const out = execFileSync("git", ["--no-replace-objects", "cat-file", "--batch"], {
        cwd: top, env, input: `${names.join("\n")}\n`, maxBuffer: 256 * 1024 * 1024, stdio: ["pipe", "pipe", "ignore"],
    });
    let at = 0;
    return names.map((name) => {
        const end = out.indexOf(10, at);
        const [, type, size] = out.toString("utf8", at, end).split(" ");
        const body = out.subarray(end + 1, end + 1 + Number(size));
        at = end + 2 + Number(size);
        if (objectName(type, body, name.length) !== name) throw new Error("object does not match its name");
        return body;
    });
}

/** git's object name: sha1, or sha256 in a sha256 repository. */
function objectName(type, body, length) {
    return crypto.createHash(length === 64 ? "sha256" : "sha1").update(`${type} ${body.length}\0`).update(body).digest("hex");
}

/** Every file of `commit`, walked from the commit's own hash: path -> {mode, name}. */
function committedFiles(top, commit) {
    const [head] = readObjects(top, [commit]);
    let level = [["", head.toString("utf8").match(/^tree ([0-9a-f]+)$/m)[1]]];
    const files = new Map();
    const width = commit.length / 2;
    while (level.length > 0) {
        const trees = readObjects(top, level.map(([, name]) => name));
        const next = [];
        trees.forEach((tree, i) => {
            for (let at = 0; at < tree.length;) {
                const space = tree.indexOf(32, at);
                const nul = tree.indexOf(0, space);
                const mode = tree.toString("utf8", at, space);
                const file = `${level[i][0]}${tree.toString("utf8", space + 1, nul)}`;
                const name = tree.toString("hex", nul + 1, nul + 1 + width);
                at = nul + 1 + width;
                if (mode === "40000") next.push([`${file}/`, name]);
                else files.set(file, { mode, name });
            }
        });
        level = next;
    }
    return files;
}

/**
 * The working folder must hold exactly the files of the signed commit, byte for
 * byte, plus this run's own inputs and output. git's index, ignore rules and
 * filters are not consulted.
 * @returns {string|null} why the tree is not the committed one, or null.
 */
function checkCleanTree({ cwd, commit, expectation, plan, storeRoot, falconRoot = FALCON_ROOT }) {
    try {
        const top = fs.realpathSync(git(cwd, ["rev-parse", "--show-toplevel"]).trim());
        const relative = (p) => path.relative(top, p).split(path.sep).join("/");
        const resolve = (p) => fs.realpathSync(path.resolve(cwd, p));
        // Installed inside the repository, Falcon's own code would be judging itself unverified.
        if (inside(fs.realpathSync(falconRoot), top)) {
            return "Strict run refused: install Falcon outside the repository being judged (for example with npx or a global install).";
        }
        const files = committedFiles(top, commit);
        // macOS and Windows ignore case, so a folder renamed only by case is the same folder.
        const folded = [...files.keys()].map((f) => f.toLowerCase());
        const holdsCommitted = (dir) => folded.some((f) => f.startsWith(`${dir.toLowerCase()}/`));

        if (!files.has(relative(resolve(plan)))) return "The plan must be a committed file in this repository.";

        const changed = (file) => `Strict run refused: ${file} is not as committed. Commit or restore it (files are compared byte for byte).`;
        for (const [file, entry] of files) {
            const full = path.join(top, file);
            let body = null;
            try {
                const stat = fs.lstatSync(full);
                if (entry.mode === "120000" && stat.isSymbolicLink()) {
                    // A link may only lead to something this commit also pins.
                    const target = relative(fs.realpathSync(full));
                    if (files.has(target) || holdsCommitted(target)) body = Buffer.from(fs.readlinkSync(full));
                }
                else if (entry.mode.startsWith("100") && stat.isFile()) body = fs.readFileSync(full);
            } catch { /* missing counts as changed */ }
            // A submodule (160000) cannot be proven from this commit, so it never matches.
            if (!body || objectName("blob", body, commit.length) !== entry.name) return changed(file);
        }

        const exact = new Set([expectation, `${expectation}.sig`].map((f) => relative(resolve(f))));
        const here = relative(fs.realpathSync(cwd));
        const bases = here ? ["", `${here}/`] : [""];
        const output = new Set(bases.flatMap((base) => OUTPUT_DIRS.map((dir) => `${base}${dir}`)));
        const reports = `${bases[bases.length - 1]}reports/`;
        let store = null;
        if (storeRoot) {
            const asked = path.resolve(cwd, storeRoot);
            const realStore = fs.existsSync(asked) ? fs.realpathSync(asked) : asked;
            // A store root that holds the repository would exempt everything in it.
            if (inside(top, realStore)) return "--store-root must not contain the repository.";
            if (inside(realStore, top)) store = `${relative(realStore)}/`;
        }

        const pending = [""];
        while (pending.length > 0) {
            const folder = pending.pop();
            for (const item of fs.readdirSync(path.join(top, folder), { withFileTypes: true })) {
                const file = `${folder}${item.name}`;
                if (file === ".git") continue;
                if (item.isDirectory()) {
                    const dependencies = item.name === "node_modules" && (folder === "" || files.has(`${folder}package.json`));
                    if ((dependencies || output.has(file)) && !holdsCommitted(file)) continue;
                    pending.push(`${file}/`);
                    continue;
                }
                if (files.has(file) || exact.has(file) || item.name === ".DS_Store") continue;
                if (file.startsWith(reports)) continue;
                if (store && file.startsWith(store) && STORE_FILE.test(file.slice(store.length))) continue;
                return "Strict run refused: the folder holds files the commit does not, ignored ones such as .env included. Commit, remove or move them.";
            }
        }
        return null;
    } catch {
        return "Strict run refused: the git working tree could not be checked.";
    }
}

module.exports = { KEY_ENV, CONTEXT, git, checkSignature, checkCleanTree };
