const BrowserManager = require("./BrowserManager");
const APIClient = require("./APIClient");
const DBClient = require("./DBClient");
const { categorizeDbError } = require("./dbErrors");
const ReportManager = require("./ReportManager");
const Logger = require("../../utils/Logger");

class ServiceContainer {
    constructor() {
        this.services = new Map();
    }

    register(name, instance) {
        if (!this.services.has(name)) {
            this.services.set(name, instance);
        }
    }

    get(name) {
        if (!this.services.has(name)) {
            throw new Error(`❌ Service '${name}' not registered`);
        }
        return this.services.get(name);
    }

    // dbClient registration is best-effort (see below) — callers that can run
    // without a database (UI/API tests) should use this instead of get().
    getOptional(name) {
        return this.services.has(name) ? this.services.get(name) : null;
    }
}

// Ensure DBClient only loads when required
const serviceContainer = new ServiceContainer();
serviceContainer.register("browserManager", new BrowserManager());
serviceContainer.register("apiClient", new APIClient());

try {
    serviceContainer.register("dbClient", new DBClient()); 
} catch (error) {
    Logger.error(`❌ Failed to register DBClient: ${categorizeDbError(error)}`);
    // Nothing above an import can catch this, so Node prints it: keep paths and hosts out.
    if (process.env.DB_HOST && process.env.DB_USER) {
        throw Object.assign(new Error(`DBClient registration failed: ${categorizeDbError(error)}`), { code: error.code });
    }
}

serviceContainer.register("reportManager", new ReportManager());

module.exports = serviceContainer;
