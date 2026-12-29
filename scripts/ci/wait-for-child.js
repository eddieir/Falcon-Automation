"use strict";

// Resolves with the child's exit. A cancelled wrapper passes SIGINT/SIGTERM on, so the run is never orphaned.
module.exports = function waitForChild(child) {
    const forward = (signal) => child.kill(signal);
    const signals = ["SIGINT", "SIGTERM"];
    signals.forEach((s) => process.on(s, forward));
    return new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("exit", (code, signal) => resolve({ code, signal }));
    }).finally(() => signals.forEach((s) => process.removeListener(s, forward)));
};
