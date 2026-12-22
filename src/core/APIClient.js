const axios = require("axios");
const Logger = require("../../utils/Logger");

class APIClient {
    async get(url, headers = {}) {
        Logger.info(`Sending GET request to ${url}`);
        return await axios.get(url, { headers });
    }

    async post(url, data, headers = {}) {
        Logger.info(`Sending POST request to ${url}`);
        return await axios.post(url, data, { headers });
    }
}

module.exports = APIClient;
