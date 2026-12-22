// @ts-check
"use strict";
/**
 * Reduces a fetched page to static markup: comments, scripts, styles, links and
 * noscript blocks are removed. A scanner rather than one-pass regexes, so that
 * removing one match cannot assemble another out of the surrounding text.
 */
const BLOCKS = ["script", "style", "noscript"];

const isNameEnd = (c) => c === undefined || c === ">" || c === "/" || c.trim() === "";

function findTag(lower, prefix, from) {
    for (let i = lower.indexOf(prefix, from); i !== -1; i = lower.indexOf(prefix, i + 1)) {
        if (isNameEnd(lower[i + prefix.length])) return i;
    }
    return -1;
}

/** Index just past the next ">" at or after `from`, or the end of the text. */
function past(text, from) {
    const gt = text.indexOf(">", from);
    return gt === -1 ? text.length : gt + 1;
}

/** The first removable span as [start, end), or null when none is left. */
function nextSpan(html) {
    const lower = html.toLowerCase();
    const spans = [];
    const comment = lower.indexOf("<!--");
    if (comment !== -1) {
        const close = lower.indexOf("-->", comment + 4);
        spans.push([comment, close === -1 ? html.length : close + 3]);
    }
    for (const name of BLOCKS) {
        const open = findTag(lower, `<${name}`, 0);
        if (open === -1) continue;
        const close = findTag(lower, `</${name}`, open + 1);
        spans.push([open, close === -1 ? html.length : past(html, close)]);
    }
    const link = findTag(lower, "<link", 0);
    if (link !== -1) spans.push([link, past(html, link)]);
    return spans.sort((a, b) => a[0] - b[0])[0] || null;
}

function strip(html) {
    let out = html;
    for (let span = nextSpan(out); span; span = nextSpan(out)) out = out.slice(0, span[0]) + out.slice(span[1]);
    return out;
}

module.exports = { strip };
