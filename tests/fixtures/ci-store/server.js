#!/usr/bin/env node
"use strict";
// Dependency-free local "store" fixture for CI: login, inventory, cart,
// checkout, confirmation pages plus a tiny users/posts JSON API. Mirrors
// scripts/fixture/server.js's shape (createServer/start) so CI never depends
// on a real external site (saucedemo.com / jsonplaceholder.typicode.com).
const http = require("node:http");

const USERS = [
    { id: 1, name: "Leanne Graham", username: "Bret", email: "leanne@example.test" },
    { id: 2, name: "Ervin Howell", username: "Antonette", email: "ervin@example.test" },
    { id: 3, name: "Clementine Bauch", username: "Samantha", email: "clementine@example.test" },
];

const POSTS = [
    { id: 1, title: "First post", body: "Fixture post body one" },
    { id: 2, title: "Second post", body: "Fixture post body two" },
    { id: 3, title: "Third post", body: "Fixture post body three" },
];

/** What the store persisted for the strict-checkout proof, per injected fault. */
function storedCheckout(fault) {
    const order = { buyer: "buyer-A", amountCents: 4200, items: ["sku-1"] };
    if (fault === "wrong-amount") order.amountCents = 4100;
    if (fault === "wrong-buyer") order.buyer = "buyer-B";
    if (fault === "two-items") order.items = ["sku-1", "sku-2"];
    return { order: fault === "absent-order" ? null : order, payments: fault === "payment-marker" ? ["charge-1"] : [] };
}

function defaultState() {
    return {
        cartCount: 0,
        fault: null, // one of: wrong-count | missing-confirmation | wrong-id | malformed-schema | failed-create
        nextPostId: POSTS.length + 1,
        posts: POSTS.map((p) => ({ ...p })),
    };
}

function layout(title, body) {
    return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${title}</title></head>
<body>
${body}
</body></html>
`;
}

function loginPage() {
    return layout(
        "CI Store — Login",
        `<form method="POST" action="/login">
<label for="user-name">Username</label>
<input id="user-name" name="username" type="text">
<label for="password">Password</label>
<input id="password" name="password" type="password">
<button data-test="login-button" type="submit">Login</button>
</form>`
    );
}

function inventoryPage(state) {
    return layout(
        "CI Store — Inventory",
        `<div class="inventory_list">
<div class="inventory_item">
<span>Fixture Widget</span>
<a data-test="add-to-cart-widget" href="/cart/add">Add to cart</a>
</div>
</div>
<a class="shopping_cart_link" href="/cart.html">Cart <span class="shopping_cart_badge">${state.cartCount}</span></a>`
    );
}

function cartPage() {
    return layout(
        "CI Store — Cart",
        `<a data-test="checkout" href="/checkout-step-one.html">Checkout</a>`
    );
}

function checkoutStepOnePage() {
    return layout(
        "CI Store — Checkout Step One",
        `<form method="POST" action="/checkout">
<input data-test="firstName" name="firstName" type="text">
<input data-test="lastName" name="lastName" type="text">
<input data-test="postalCode" name="postalCode" type="text">
<button data-test="continue" type="submit">Continue</button>
</form>`
    );
}

function checkoutStepTwoPage() {
    return layout(
        "CI Store — Checkout Step Two",
        `<a data-test="finish" href="/checkout-complete.html">Finish</a>`
    );
}

function checkoutCompletePage(state) {
    // The only place the "missing-confirmation" fault takes effect — every
    // other page/route ignores state.fault.
    const header = state.fault === "missing-confirmation"
        ? ""
        : `<h2 class="complete-header">Thank you for your order!</h2>`;
    return layout("CI Store — Order Complete", header);
}

function createServer(options = {}) {
    const state = defaultState();

    function send(res, status, type, body) {
        res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store" });
        res.end(body);
    }
    function sendJson(res, status, obj) {
        send(res, status, "application/json", JSON.stringify(obj));
    }
    function sendHtml(res, status, html) {
        send(res, status, "text/html; charset=utf-8", html);
    }

    const server = http.createServer((req, res) => {
        let pathname;
        try {
            pathname = new URL(req.url, "http://127.0.0.1").pathname;
        } catch {
            return send(res, 400, "text/plain; charset=utf-8", "Bad Request");
        }

        // Strict-checkout proof: the page always shows 4200; only storage is faulted.
        if (pathname === "/checkout-proof.html") {
            return sendHtml(res, 200, '<!doctype html><title>checkout</title><input id="total" aria-label="Total in cents" value="4200" readonly><button id="ping" type="button">Ping</button><h1 id="title">Order  confirmed</h1><p id="money">USD 42.00</p>' + (req.url.includes("late") ? '<script>setTimeout(() => { document.body.insertAdjacentHTML("beforeend", "<b id=error>declined</b>"); }, ' + (Number(new URL(req.url, "http://x").searchParams.get("late")) || 700) + ')</script>' : ""));
        }
        if (pathname === "/api/order") return sendJson(res, 200, storedCheckout(state.fault));

        if (pathname === "/__reset" && req.method === "POST") {
            Object.assign(state, defaultState());
            return sendJson(res, 200, { ok: true });
        }
        if (pathname === "/__state" && req.method === "GET") {
            return sendJson(res, 200, state);
        }
        if (pathname === "/__fault" && req.method === "POST") {
            let body = "";
            req.on("data", (c) => { body += c; });
            req.on("end", () => {
                let parsed = {};
                try { parsed = body ? JSON.parse(body) : {}; } catch { /* leave empty */ }
                state.fault = parsed.type || null;
                sendJson(res, 200, { ok: true, fault: state.fault });
            });
            return;
        }

        if (req.method === "GET" || req.method === "HEAD") {
            if (pathname === "/" || pathname === "/index.html") return sendHtml(res, 200, loginPage());
            if (pathname === "/inventory.html") return sendHtml(res, 200, inventoryPage(state));
            if (pathname === "/cart/add") {
                state.cartCount += 1;
                res.writeHead(302, { Location: "/inventory.html" });
                return res.end();
            }
            if (pathname === "/cart.html") return sendHtml(res, 200, cartPage());
            if (pathname === "/checkout-step-one.html") return sendHtml(res, 200, checkoutStepOnePage());
            if (pathname === "/checkout-step-two.html") return sendHtml(res, 200, checkoutStepTwoPage());
            if (pathname === "/checkout-complete.html") return sendHtml(res, 200, checkoutCompletePage(state));

            if (pathname === "/api/users") {
                if (state.fault === "wrong-count") return sendJson(res, 200, []);
                if (state.fault === "malformed-schema") {
                    return sendJson(res, 200, USERS.map(({ id, name }) => ({ id, name })));
                }
                return sendJson(res, 200, USERS);
            }
            const userMatch = /^\/api\/users\/(\d+)$/.exec(pathname);
            if (userMatch) {
                const id = Number(userMatch[1]);
                if (state.fault === "wrong-id") {
                    const other = USERS.find((u) => u.id !== id) || USERS[0];
                    return sendJson(res, 200, other);
                }
                const user = USERS.find((u) => u.id === id);
                return user ? sendJson(res, 200, user) : sendJson(res, 404, { error: "not found" });
            }

            if (pathname === "/api/posts") {
                if (state.fault === "wrong-count") return sendJson(res, 200, []);
                if (state.fault === "malformed-schema") {
                    return sendJson(res, 200, state.posts.map(({ id, title }) => ({ id, title })));
                }
                return sendJson(res, 200, state.posts);
            }
            const postMatch = /^\/api\/posts\/(\d+)$/.exec(pathname);
            if (postMatch) {
                const id = Number(postMatch[1]);
                if (state.fault === "wrong-id") {
                    const other = state.posts.find((p) => p.id !== id) || state.posts[0];
                    return sendJson(res, 200, other);
                }
                const post = state.posts.find((p) => p.id === id);
                return post ? sendJson(res, 200, post) : sendJson(res, 404, { error: "not found" });
            }

            return send(res, 404, "text/plain; charset=utf-8", "Not Found");
        }

        // Post/redirect/get, so submitted fields never land in the next URL.
        const next = { "/login": "/inventory.html", "/checkout": "/checkout-step-two.html" }[pathname];
        if (req.method === "POST" && next) {
            req.resume();
            res.writeHead(303, { Location: next });
            return res.end();
        }

        if (req.method === "POST" && pathname === "/api/posts") {
            let body = "";
            req.on("data", (c) => { body += c; });
            req.on("end", () => {
                if (state.fault === "failed-create") {
                    return sendJson(res, 500, { error: "forced failure" });
                }
                let parsed = {};
                try { parsed = body ? JSON.parse(body) : {}; } catch { /* leave empty */ }
                const created = { id: state.nextPostId++, title: parsed.title || "", body: parsed.body || "" };
                state.posts.push(created);
                sendJson(res, 201, created);
            });
            return;
        }

        return send(res, 405, "text/plain; charset=utf-8", "Method Not Allowed");
    });
    server.ciStoreState = state;
    return server;
}

function start(options = {}) {
    const port = options.port === undefined ? 0 : options.port;
    const server = createServer(options);
    return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", () => resolve(server));
    });
}

function reset(server) {
    Object.assign(server.ciStoreState, defaultState());
}

module.exports = { createServer, start, reset, USERS, POSTS };
