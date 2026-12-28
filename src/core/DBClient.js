const { optionalRequire } = require("./util/optionalRequire");
require("dotenv").config({ quiet: true });
const Logger = require("../../utils/Logger");
const fs = require("fs");
const { categorizeDbError } = require("./dbErrors");

/**
 * DBClient — PostgreSQL connection pool wrapper.
 *
 * Phase 1 fix:
 *   The Pool constructor contained a duplicate `ssl` key.  JavaScript object
 *   literals silently overwrite earlier keys with the same name, so the second
 *   `ssl: { rejectUnauthorized: false }` replaced the first entry that carried
 *   the actual certificate files.  The result: SSL cert verification was
 *   disabled, and the ca/key/cert values were never passed to the driver —
 *   making mTLS connections impossible and leaving rejectUnauthorized=false
 *   as the only "security" in place.
 *
 *   Fixed by merging both ssl entries into one, with an optional cert-loading
 *   path that activates only when the relevant env vars are present.  This
 *   preserves backward compatibility for environments that use password-only
 *   connections while enabling full mTLS where certs are configured.
 */
class DBClient {
    constructor() {
        if (!process.env.DB_HOST || !process.env.DB_USER) {
            throw new Error("❌ Database credentials are missing! Check your .env file.");
        }

        const sslConfig = this._buildSSLConfig();

        const { Pool } = optionalRequire("pg", "Database testing", require);
        this.pool = new Pool({
            host: process.env.DB_HOST,
            port: process.env.DB_PORT || 5432,
            user: process.env.DB_USER,
            password: process.env.DB_PASS,
            database: process.env.DB_NAME,
            ssl: sslConfig,
            statement_timeout: 5000,
            application_name: "Falcon-Automation",
        });

        this.pool.on("error", (err) => {
            Logger.error(`❌ Unexpected database pool error: ${categorizeDbError(err)}`);
        });
    }

    /**
     * Build the SSL configuration object.
     *
     * If SSL_CA_FILE, SSL_KEY_FILE, and SSL_CERT_FILE are all set, full mTLS
     * is configured with cert verification enabled.
     *
     * If only some env vars are present, or none, a safe default is used with
     * rejectUnauthorized controlled by SSL_REJECT_UNAUTHORIZED (default: true).
     *
     * @returns {Object|boolean} pg-compatible ssl config, or false to disable SSL
     */
    _buildSSLConfig() {
        const useTLS = process.env.DB_SSL !== "false";
        if (!useTLS) return false;

        const caFile  = process.env.SSL_CA_FILE;
        const keyFile = process.env.SSL_KEY_FILE;
        const certFile = process.env.SSL_CERT_FILE;

        // Full mTLS: all three cert files must be present and readable
        if (caFile && keyFile && certFile) {
            try {
                return {
                    rejectUnauthorized: process.env.SSL_REJECT_UNAUTHORIZED !== "false",
                    ca:   fs.readFileSync(caFile).toString(),
                    key:  fs.readFileSync(keyFile).toString(),
                    cert: fs.readFileSync(certFile).toString(),
                };
            } catch (err) {
                // Safe category only — fs error messages embed the filesystem
                // path, which must never reach Falcon logs. The original err
                // (path and all) is still thrown, so callers keep today's
                // exception contract.
                Logger.error(`❌ Failed to load SSL certificate files: ${categorizeDbError(err)}`);
                throw err;
            }
        }

        // Not full mTLS. A CA-only setup (no key, no cert at all) is a
        // deliberate, valid configuration — plain TLS trusting a specific CA
        // — and needs no warning. Anything with exactly one of key/cert, or
        // both but no CA, is a half-configured mTLS attempt: a client
        // certificate was intended but will NOT be presented, so warn once,
        // without ever implying a client cert is in play.
        if (keyFile || certFile) {
            Logger.warning(
                "⚠️  Incomplete client certificate configuration (SSL_CA_FILE/SSL_KEY_FILE/SSL_CERT_FILE) — " +
                "connecting without a client certificate; this is NOT mutual TLS. " +
                "Set all three env vars together to enable mTLS."
            );
        }

        const partialConfig = {
            rejectUnauthorized: process.env.SSL_REJECT_UNAUTHORIZED !== "false",
        };

        // Even without a client cert/key pair, a configured CA must still be
        // trusted — otherwise CA-only TLS silently falls back to Node's
        // default trust store instead of the configured CA (issue #114).
        if (caFile) {
            try {
                partialConfig.ca = fs.readFileSync(caFile).toString();
            } catch (err) {
                Logger.error(`❌ Failed to load SSL CA file: ${categorizeDbError(err)}`);
                throw err;
            }
        }

        return partialConfig;
    }

    async query(sql, params = []) {
        let client;
        try {
            Logger.info("🔹 Running DB query");
            client = await this.pool.connect();
            const res = await client.query(sql, params);
            return res.rows;
        } catch (error) {
            Logger.error(`❌ Database Query Failed: ${categorizeDbError(error)}`);
            throw error;
        } finally {
            if (client) client.release();
        }
    }

    /** Gracefully shut down all connections in the pool. */
    async close() {
        await this.pool.end();
        Logger.info("🔌 Database connection pool closed.");
    }
}

module.exports = DBClient;
