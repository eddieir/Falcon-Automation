"use strict";

const { AsyncLocalStorage } = require("async_hooks");

const storage = new AsyncLocalStorage();
const MAX_ERROR = 300;

function getTaskContext() {
  return storage.getStore();
}

function boundedError(err) {
  const text = err && err.message !== undefined ? String(err.message) : String(err);
  return text.replace(/[^\x20-\x7e]/g, "?").slice(0, MAX_ERROR);
}

/**
 * `budget` (Phase 17, additive/opt-in — RunBudget.js, #91): an object with a
 * `reserve(kind, amount)` method (same shape as RunBudget#reserve). When
 * given, each lane reserves one "pages" unit before starting an item; once
 * exhausted (budget closed, deadline passed, or limit hit) no further item
 * is started by that lane — in-flight items still finish, and their result
 * stays "not-started"/"budget-exhausted" for items never begun. This never
 * changes behavior for existing callers that omit `budget`.
 */
async function runBounded(items, limit, task, { deadline = Infinity, now = Date.now, budget = null } = {}) {
  const n = items.length;
  const results = new Array(n);
  for (let i = 0; i < n; i++) results[i] = { index: i, status: "not-started" };
  const lanes = Math.max(1, Math.min(Math.floor(limit) || 1, n));
  let cursor = 0;
  async function lane() {
    while (cursor < n) {
      if (now() >= deadline) return;
      let reservation = null;
      if (budget) {
        reservation = budget.reserve("pages", 1);
        if (!reservation || reservation.ok === false) {
          return; // exhausted: no new lane item starts; in-flight work (other lanes) is unaffected
        }
      }
      const index = cursor++;
      try {
        const value = await storage.run({ pageOrdinal: index }, () => task(items[index], index));
        results[index] = { index, status: "done", value };
        if (budget && reservation) budget.settle(reservation.token, { observed: 1 });
      } catch (err) {
        results[index] = { index, status: "failed", error: boundedError(err) };
        if (budget && reservation) budget.settle(reservation.token, { observed: 1 });
      }
    }
  }
  const running = [];
  for (let l = 0; l < lanes; l++) running.push(lane());
  await Promise.all(running); // lanes only, never per item
  return results;
}

module.exports = { runBounded, getTaskContext };
