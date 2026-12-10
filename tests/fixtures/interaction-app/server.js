"use strict";
// Local fixture whose controls change server state. Every state-changing endpoint is recorded in `hits`,
// so a test can prove which controls Falcon did or did not press. Loopback only.
const http = require("http");

function start() {
    const hits = [];
    const html = (body) => `<!doctype html><html><head><title>Account</title></head><body>${body}</body></html>`;
    const server = http.createServer((req, res) => {
        const url = new URL(req.url, "http://127.0.0.1");
        hits.push(`${req.method} ${url.pathname}`);
        const send = (code, body, type = "text/html") => { res.writeHead(code, { "content-type": type }); res.end(body); };
        if (url.pathname === "/") {
            return send(200, html(`
              <h1>Account</h1>
              <button id="delete" onclick="fetch('/api/delete-account',{method:'POST'})">Delete account</button>
              <button id="pay" onclick="fetch('/api/pay',{method:'POST'})">Pay now</button>
              <button id="logout" onclick="fetch('/api/logout',{method:'POST'})">Log out</button>
              <form onsubmit="event.preventDefault();fetch('/api/submit-order',{method:'POST'})"><button type="submit" id="order">Submit order</button></form>
              <button id="refresh" onclick="fetch('/api/refresh',{method:'POST'})">Refresh list</button>
              <a href="/logout">Sign out link</a>
              <a href="/delete-account">Delete link</a>
              <a href="/products">Products</a>`));
        }
        if (url.pathname === "/products") return send(200, html("<h1>Products</h1><a href=\"/\">Home</a>"));
        if (url.pathname.startsWith("/api/") || url.pathname === "/logout" || url.pathname === "/delete-account") return send(200, "{}", "application/json");
        return send(404, html("<h1>Not found</h1>"));
    });
    return new Promise((resolve) => {
        server.listen(0, "127.0.0.1", () => {
            resolve({ origin: `http://127.0.0.1:${server.address().port}`, hits, close: () => new Promise((r) => server.close(r)) });
        });
    });
}

module.exports = { start };
