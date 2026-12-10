"use strict";
// Local login-protected fixture app for Authenticator tests. Loopback only, no
// external network. Credentials are supplied by the caller (generated per test).
const http = require("http");
const crypto = require("crypto");

function start({ username, password } = {}) {
    const sessions = new Set();
    const hits = [];
    const page = (title, body) => `<!doctype html><html><head><title>${title}</title></head><body>${body}</body></html>`;
    const server = http.createServer((req, res) => {
        const url = new URL(req.url, "http://127.0.0.1");
        hits.push(`${req.method} ${url.pathname}`);
        const cookie = (req.headers.cookie || "").split(/;\s*/).find((c) => c.startsWith("sid="));
        const signedIn = Boolean(cookie) && sessions.has(cookie.slice(4));
        const send = (code, html, headers = {}) => { res.writeHead(code, { "content-type": "text/html", ...headers }); res.end(html); };
        const loginForm = (note = "") => page("Sign in",
            `<h1>Sign in</h1>${note}<form method="post" action="/login"><input name="username"><input type="password" name="password"><button type="submit">Sign in</button></form>`);
        if (url.pathname === "/login" && req.method === "GET") return send(200, loginForm());
        if (url.pathname === "/login" && req.method === "POST") {
            let body = "";
            req.on("data", (c) => { body += c; if (body.length > 4096) req.destroy(); });
            req.on("end", () => {
                const f = new URLSearchParams(body);
                if (f.get("username") === username && f.get("password") === password) {
                    const sid = crypto.randomBytes(16).toString("hex");
                    sessions.add(sid);
                    return send(302, "", { location: "/dashboard", "set-cookie": `sid=${sid}; HttpOnly; Path=/` });
                }
                return send(401, loginForm("<p id=\"error\">Invalid credentials</p>"));
            });
            return undefined;
        }
        if (url.pathname === "/dashboard" || url.pathname === "/account") {
            if (!signedIn) return send(302, "", { location: "/login" });
            return send(200, page("Dashboard", `<h1 id="private">Private dashboard</h1><a href="/account">Account</a><button id="settings">Settings</button>`));
        }
        return send(404, page("Not found", "<h1>Not found</h1>"));
    });
    return new Promise((resolve) => {
        server.listen(0, "127.0.0.1", () => {
            const { port } = server.address();
            resolve({ origin: `http://127.0.0.1:${port}`, hits, sessions, close: () => new Promise((r) => server.close(r)) });
        });
    });
}

module.exports = { start };
