"use strict";

// Safe, bounded categories for Falcon logs and reports. Driver and filesystem
// errors carry paths, hosts, database names and usernames in their messages.
function categorizeDbError(err) {
    switch (err && err.code) {
        case "ENOENT": return "file not found";
        case "EACCES":
        case "EPERM": return "permission denied";
        case "ECONNREFUSED": return "connection refused";
        case "ENOTFOUND": return "host not found";
        case "ETIMEDOUT": return "connection timed out";
        case "28P01":
        case "28000": return "authentication failed";
        case "3D000": return "database not found";
        default: return "unexpected error";
    }
}

/** For code that records an error: coded (driver/system) errors are replaced, our own assertions are kept. */
function safeDbError(err) {
    return err && err.code ? new Error(`Database error: ${categorizeDbError(err)}`) : err;
}

module.exports = { categorizeDbError, safeDbError };
