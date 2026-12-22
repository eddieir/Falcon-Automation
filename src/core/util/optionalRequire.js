"use strict";

/**
 * Loads an optional dependency, turning "module not found" into one line that
 * says which feature needs it and how to install it. Any other load error is
 * passed through unchanged.
 */
function optionalRequire(name, feature, load = require) {
    try {
        return load(name);
    } catch (error) {
        const missing = error && error.code === "MODULE_NOT_FOUND" && String(error.message).includes(`'${name}'`);
        if (!missing) throw error;
        const hint = new Error(`${feature} needs the optional package "${name}". Install it with: npm install ${name}`);
        hint.code = "FALCON_OPTIONAL_DEPENDENCY_MISSING";
        throw hint;
    }
}

module.exports = { optionalRequire };
