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
 * Every tracked change and every file git does not know about, except this run's
 * own inputs and output.
 * @returns {string|null} why the tree is not the committed one, or null.
 */
function checkCleanTree({ cwd, expectation, plan, storeRoot }) {
    try {
        const top = fs.realpathSync(git(cwd, ["rev-parse", "--show-toplevel"]).trim());
        const relative = (p) => path.relative(top, p).split(path.sep).join("/");
        const resolve = (p) => fs.realpathSync(path.resolve(cwd, p));

        const planPath = resolve(plan);
        if (!inside(planPath, top)) return "The plan must be a committed file in this repository.";
        try {
            git(top, ["ls-files", "--error-unmatch", "--", relative(planPath)]);
        } catch {
            return "The plan must be a committed file in this repository.";
        }

        const exact = new Set([expectation, `${expectation}.sig`].map((f) => relative(resolve(f))));
        const here = relative(fs.realpathSync(cwd));
        const bases = here ? ["", `${here}/`] : [""];
        const reports = `${bases[bases.length - 1]}reports/`;
        const output = bases.flatMap((base) => OUTPUT_DIRS.map((dir) => `${base}${dir}/`));
        const tracked = new Set(git(top, ["ls-files", "-z"]).split("\0"));
        // Ignored dependencies belong next to a committed package.json, or at the root.
        const dependencies = (file) => {
            const at = /^(.*?\/)??node_modules\//.exec(file);
            return !!at && (!at[1] || tracked.has(`${at[1]}package.json`));
        };
        // git hides changes to files marked assume-unchanged (lowercase) or skip-worktree (S).
        if (git(top, ["ls-files", "-v", "-z"]).split("\0").some((line) => /^[a-zS] /.test(line))) {
            return "Strict run refused: some files are hidden from git (assume-unchanged or skip-worktree). Clear them with git update-index --no-assume-unchanged or --no-skip-worktree, then run again.";
        }
        let store = null;
        if (storeRoot) {
            const asked = path.resolve(cwd, storeRoot);
            const realStore = fs.existsSync(asked) ? fs.realpathSync(asked) : asked;
            // A store root that holds the repository would exempt everything in it.
            if (inside(top, realStore)) return "--store-root must not contain the repository.";
            if (inside(realStore, top)) store = `${relative(realStore)}/`;
        }

        const status = git(top, ["status", "--porcelain", "-z", "--untracked-files=all", "--ignored=matching", "--ignore-submodules=none"]);
        for (const entry of status.split("\0").filter(Boolean)) {
            const state = entry.slice(0, 2);
            const file = entry.slice(3);
            const unknown = state === "??" || state === "!!";
            if (unknown && (exact.has(file) || file.startsWith(reports))) continue;
            if (unknown && store && file.startsWith(store) && STORE_FILE.test(file.slice(store.length))) continue;
            if (state === "!!" && (output.some((p) => file.startsWith(p)) || dependencies(file) || /(^|\/)\.DS_Store$/.test(file))) continue;
            return "Strict run refused: the working tree has uncommitted or unexpected files, ignored ones such as .env included. Commit, remove or move them; git status --ignored lists them.";
        }
        return null;
    } catch {
        return "Strict run refused: the git working tree could not be checked.";
    }
}

module.exports = { KEY_ENV, CONTEXT, git, checkSignature, checkCleanTree };
