"use strict"; const m = require("./mathLib"); module.exports = { total: (l) => l.reduce(m.add, 0) };
