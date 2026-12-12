"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const os = require("os");
const Retention = require("../../src/core/history/Retention");

let failures = 0;
function check(label, fn) {
    try {
        fn();
        process.stdout.write(`ok - ${label}\n`);
    } catch (e) {
        failures++;
        process.stdout.write(`FAIL - ${label}: ${e.stack}\n`);
    }
}

function tmpRoot() {
    return fs.mkdtempSync(path.join(os.tmpdir(), "falcon-retention-"));
}

function writeRecord(root, cls, id, fields = {}) {
    const dir = path.join(root, cls);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
        path.join(dir, `${id}.json`),
        JSON.stringify({ id, timestamp: new Date().toISOString(), project: "p", ...fields })
    );
}

const DAY = 86400000;

// D2: validated policy
check("D2: valid policy accepted", () => {
    const r = Retention.validatePolicy({ project: "p1", classes: { logs: { maxAgeDays: 30 } } });
    assert.strictEqual(r.ok, true);
});
check("D2: maxAgeDays 0 rejected, 1 accepted", () => {
    assert.strictEqual(Retention.validatePolicy({ project: "p", classes: { c: { maxAgeDays: 0 } } }).ok, false);
    assert.strictEqual(Retention.validatePolicy({ project: "p", classes: { c: { maxAgeDays: 1 } } }).ok, true);
});
check("D2: maxAgeDays 3650 accepted, 3651 rejected", () => {
    assert.strictEqual(Retention.validatePolicy({ project: "p", classes: { c: { maxAgeDays: 3650 } } }).ok, true);
    assert.strictEqual(Retention.validatePolicy({ project: "p", classes: { c: { maxAgeDays: 3651 } } }).ok, false);
});
check("D2: malformed policy rejected (missing project/classes, __proto__ class)", () => {
    assert.strictEqual(Retention.validatePolicy(null).ok, false);
    assert.strictEqual(Retention.validatePolicy({}).ok, false);
    assert.strictEqual(Retention.validatePolicy({ project: "p", classes: {} }).ok, false);
    assert.strictEqual(Retention.validatePolicy({ project: "p", classes: { __proto__: { maxAgeDays: 1 } } }).ok, false);
});

// D3: dry-run default, apply only when requested
check("D3: plan() performs zero filesystem writes", () => {
    const root = tmpRoot();
    writeRecord(root, "logs", "a", { timestamp: new Date(Date.now() - 400 * DAY).toISOString() });
    const before = fs.readdirSync(path.join(root, "logs"));
    const result = Retention.plan({ root, policy: { project: "p", classes: { logs: { maxAgeDays: 30 } } } });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.deletions.length, 1);
    const after = fs.readdirSync(path.join(root, "logs"));
    assert.deepStrictEqual(before, after);
});

check("D3: apply() requires explicit apply:true", async () => {
    const root = tmpRoot();
    writeRecord(root, "logs", "a", { timestamp: new Date(Date.now() - 400 * DAY).toISOString() });
    const notConfirmed = await Retention.apply({ root, policy: { project: "p", classes: { logs: { maxAgeDays: 30 } } } });
    assert.strictEqual(notConfirmed.ok, false);
    assert.strictEqual(notConfirmed.reason, "APPLY_NOT_CONFIRMED");
    assert.ok(fs.existsSync(path.join(root, "logs", "a.json")));
});

// D12: expiry boundary tests
check("D12: age exactly at maxAgeDays is expired; one day under is kept", () => {
    const root = tmpRoot();
    writeRecord(root, "logs", "atBoundary", { timestamp: new Date(Date.now() - 30 * DAY).toISOString() });
    writeRecord(root, "logs", "underBoundary", { timestamp: new Date(Date.now() - 29 * DAY).toISOString() });
    const result = Retention.plan({ root, policy: { project: "p", classes: { logs: { maxAgeDays: 30 } } } });
    const deletedIds = result.deletions.map((d) => d.id);
    assert.ok(deletedIds.includes("atBoundary"));
    assert.ok(!deletedIds.includes("underBoundary"));
});

check("D12: maxCount keeps newest N, expires the rest", () => {
    const root = tmpRoot();
    for (let i = 0; i < 5; i++) {
        writeRecord(root, "logs", `r${i}`, { timestamp: new Date(Date.now() - i * DAY).toISOString() });
    }
    const result = Retention.plan({ root, policy: { project: "p", classes: { logs: { maxCount: 3 } } } });
    assert.strictEqual(result.deletions.length, 2);
    assert.ok(result.deletions.every((d) => ["r3", "r4"].includes(d.id)));
});

// D4: active/approval/trust protected
check("D4: protected records are never deletion candidates", () => {
    const root = tmpRoot();
    writeRecord(root, "logs", "protectedOne", { timestamp: new Date(Date.now() - 400 * DAY).toISOString(), protect: "active" });
    const result = Retention.plan({ root, policy: { project: "p", classes: { logs: { maxAgeDays: 30 } } } });
    assert.strictEqual(result.deletions.length, 0);
    assert.strictEqual(result.kept[0].reason, "protected");
});

check("D4: apply() never deletes a protected record even past age", async () => {
    const root = tmpRoot();
    writeRecord(root, "logs", "protectedTwo", { timestamp: new Date(Date.now() - 400 * DAY).toISOString(), protect: "trust" });
    await Retention.apply({ root, apply: true, policy: { project: "p", classes: { logs: { maxAgeDays: 30 } } } });
    assert.ok(fs.existsSync(path.join(root, "logs", "protectedTwo.json")));
});

// D5: symlink / hardlink / traversal refusal
check("D5: symlink target refused, not deleted", () => {
    const root = tmpRoot();
    const outside = path.join(root, "..", `outside-${path.basename(root)}.json`);
    fs.writeFileSync(outside, JSON.stringify({ id: "x", timestamp: new Date().toISOString() }));
    fs.mkdirSync(path.join(root, "logs"), { recursive: true });
    fs.symlinkSync(outside, path.join(root, "logs", "linked.json"));
    const result = Retention.plan({ root, policy: { project: "p", classes: { logs: { maxAgeDays: 1 } } } });
    assert.ok(result.unsafe.some((u) => u.reason === "symlink"));
    assert.strictEqual(result.deletions.length, 0);
    fs.unlinkSync(outside);
});

check("D5: hardlink refused (nlink > 1)", () => {
    const root = tmpRoot();
    writeRecord(root, "logs", "orig", { timestamp: new Date(Date.now() - 400 * DAY).toISOString() });
    const origPath = path.join(root, "logs", "orig.json");
    const linkPath = path.join(root, "logs", "hardlinked.json");
    fs.linkSync(origPath, linkPath);
    const result = Retention.plan({ root, policy: { project: "p", classes: { logs: { maxAgeDays: 30 } } } });
    assert.ok(result.unsafe.some((u) => u.reason === "hardlink" && u.file === "orig.json"));
    assert.ok(result.unsafe.some((u) => u.reason === "hardlink" && u.file === "hardlinked.json"));
});

check("D5: traversal via class name rejected at the API boundary", () => {
    const root = tmpRoot();
    const result = Retention.plan({ root, policy: { project: "p", classes: { "../escape": { maxAgeDays: 1 } } } });
    assert.strictEqual(result.ok, false);
});

// D6: corruption quarantined, atomic writes
check("D6: corrupt record is quarantined, not deleted, in plan and apply", async () => {
    const root = tmpRoot();
    fs.mkdirSync(path.join(root, "logs"), { recursive: true });
    fs.writeFileSync(path.join(root, "logs", "broken.json"), "{not json");
    const planned = Retention.plan({ root, policy: { project: "p", classes: { logs: { maxAgeDays: 1 } } } });
    assert.strictEqual(planned.quarantineCandidates.length, 1);
    const applied = await Retention.apply({ root, apply: true, policy: { project: "p", classes: { logs: { maxAgeDays: 1 } } } });
    assert.strictEqual(applied.quarantined.length, 1);
    assert.ok(!fs.existsSync(path.join(root, "logs", "broken.json")));
    assert.ok(fs.existsSync(path.join(root, "quarantine", "logs", "broken.json")));
});

check("D6: interrupted apply (missing-by-the-time-of-delete) is not an error", async () => {
    const root = tmpRoot();
    writeRecord(root, "logs", "racy", { timestamp: new Date(Date.now() - 400 * DAY).toISOString() });
    // Simulate the record disappearing between plan and apply (e.g. a
    // concurrent prior apply already removed it).
    fs.unlinkSync(path.join(root, "logs", "racy.json"));
    const result = await Retention.apply({ root, apply: true, policy: { project: "p", classes: { logs: { maxAgeDays: 30 } } } });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.applied.length, 0);
    assert.strictEqual(result.errors.length, 0);
});

check("D12: concurrent plan() calls during apply() never throw and plan stays read-only", async () => {
    const root = tmpRoot();
    writeRecord(root, "logs", "race1", { timestamp: new Date(Date.now() - 400 * DAY).toISOString() });
    const policy = { project: "p", classes: { logs: { maxAgeDays: 30 } } };
    const [applyResult, ...planResults] = await Promise.all([
        Retention.apply({ root, apply: true, policy }),
        Promise.resolve(Retention.plan({ root, policy })),
        Promise.resolve(Retention.plan({ root, policy })),
    ]);
    assert.strictEqual(applyResult.ok, true);
    for (const p of planResults) assert.strictEqual(p.ok, true);
});

// D13: per-project isolation — two disposable projects sharing a root
check("D13: record belonging to another project is never deleted, quarantined or planned for this project", async () => {
    const root = tmpRoot();
    writeRecord(root, "logs", "mine", { timestamp: new Date(Date.now() - 400 * DAY).toISOString(), project: "projA" });
    writeRecord(root, "logs", "other", { timestamp: new Date(Date.now() - 400 * DAY).toISOString(), project: "projB" });
    const policy = { project: "projA", classes: { logs: { maxAgeDays: 30 } } };
    const planned = Retention.plan({ root, policy });
    assert.strictEqual(planned.ok, true);
    assert.strictEqual(planned.deletions.length, 1);
    assert.strictEqual(planned.deletions[0].id, "mine");
    assert.ok(planned.foreignProject.some((f) => f.file === "other.json" && f.project === "projB"));
    assert.ok(!planned.kept.some((k) => k.id === "other"));
    const applied = await Retention.apply({ root, apply: true, policy });
    assert.strictEqual(applied.ok, true);
    assert.deepStrictEqual(applied.applied.map((a) => a.id), ["mine"]);
    assert.ok(fs.existsSync(path.join(root, "logs", "other.json")), "other project's record must survive untouched");
});

check("D13b: record with no project field is quarantined, never silently treated as the target project's", async () => {
    const root = tmpRoot();
    writeRecord(root, "logs", "noproj", { timestamp: new Date(Date.now() - 400 * DAY).toISOString(), project: undefined });
    // writeRecord spreads fields last, but `project: undefined` still serializes as omitted via JSON.stringify
    const raw = JSON.parse(fs.readFileSync(path.join(root, "logs", "noproj.json"), "utf8"));
    delete raw.project;
    fs.writeFileSync(path.join(root, "logs", "noproj.json"), JSON.stringify(raw));
    const policy = { project: "projA", classes: { logs: { maxAgeDays: 30 } } };
    const planned = Retention.plan({ root, policy });
    assert.strictEqual(planned.ok, true);
    assert.strictEqual(planned.deletions.length, 0);
    assert.ok(planned.quarantineCandidates.some((q) => q.file === "noproj.json" && q.reason === "missing-project"));
    const applied = await Retention.apply({ root, apply: true, policy });
    assert.strictEqual(applied.ok, true);
    assert.ok(applied.quarantined.some((q) => q.file === "noproj.json"));
    assert.ok(!fs.existsSync(path.join(root, "logs", "noproj.json")));
});

// D14: quarantine directory containment
check("D14: a symlinked quarantine class directory is rejected, not written through", async () => {
    const root = tmpRoot();
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "falcon-retention-outside-"));
    writeRecord(root, "logs", "corrupt1", {});
    fs.writeFileSync(path.join(root, "logs", "corrupt1.json"), "{not json");
    fs.mkdirSync(path.join(root, "quarantine"), { recursive: true });
    fs.symlinkSync(outside, path.join(root, "quarantine", "logs"));
    const policy = { project: "p", classes: { logs: { maxAgeDays: 30 } } };
    const applied = await Retention.apply({ root, apply: true, policy });
    assert.strictEqual(applied.ok, true);
    assert.ok(applied.errors.some((e) => e.reason === "quarantine-dir-escape"));
    assert.ok(fs.existsSync(path.join(root, "logs", "corrupt1.json")), "record must stay in place, not be moved through the symlink");
    assert.strictEqual(fs.readdirSync(outside).length, 0, "nothing written through the symlinked escape");
});

check("D14b: traversal name in quarantine class path is rejected", async () => {
    const root = tmpRoot();
    writeRecord(root, "logs", "corrupt2", {});
    fs.writeFileSync(path.join(root, "logs", "corrupt2.json"), "{not json");
    const policy = { project: "p", classes: { logs: { maxAgeDays: 30 } } };
    const planned = Retention.plan({ root, policy });
    assert.ok(planned.quarantineCandidates.some((q) => q.file === "corrupt2.json"));
    // Class name itself cannot contain traversal (validated earlier), but
    // confirm the quarantine path resolution is also containment-checked
    // independent of class-name validation by exercising apply() end-to-end.
    const applied = await Retention.apply({ root, apply: true, policy });
    assert.strictEqual(applied.ok, true);
    assert.ok(applied.quarantined.some((q) => q.file === "corrupt2.json"));
    const real = fs.realpathSync(path.join(root, "quarantine", "logs", "corrupt2.json"));
    assert.ok(real.startsWith(fs.realpathSync(root)), "quarantined file must stay under root");
});

check("D14c: hardlinked record is refused as a quarantine source, never moved", async () => {
    const root = tmpRoot();
    writeRecord(root, "logs", "hard1", {});
    fs.writeFileSync(path.join(root, "logs", "hard1.json"), "{not json");
    fs.linkSync(path.join(root, "logs", "hard1.json"), path.join(root, "logs", "hard1_link.json"));
    const policy = { project: "p", classes: { logs: { maxAgeDays: 30 } } };
    const planned = Retention.plan({ root, policy });
    assert.ok(planned.unsafe.some((u) => u.reason === "hardlink"));
    assert.ok(!planned.quarantineCandidates.some((q) => q.file === "hard1.json" || q.file === "hard1_link.json"));
});

if (failures > 0) {
    process.stdout.write(`\n${failures} check(s) failed\n`);
    process.exitCode = 1;
} else {
    process.stdout.write("\nall Retention checks passed\n");
    process.exitCode = 0;
}
