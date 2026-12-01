#!/usr/bin/env node
/**
 * build.mjs — fetch BlueSkyXN/AdGuardHomeRules master/all.txt, repair its
 * broken `!#include` directives, and emit a uBO-consumable list into dist/.
 *
 * Zero dependencies. Node >= 18 (uses global fetch).
 *
 * Why this exists:
 *   all.txt line 471499 is `!#include nocoin-ublock.txt`, and that file has
 *   never existed in the repo (404 on master and main, 0 commits by path).
 *   uBlock Origin aborts the WHOLE list when any include cannot be fetched:
 *     js/assets.js:479-487
 *       if ( part !== undefined ) {
 *           return { url: mainlistURL, content: '', error: part.error };
 *       }
 *   => the list always parsed as 0 entries and was never cached.
 *
 *   Second trap: uBO only treats a list as valid if `[Adblock Plus 2.0]` is on
 *   the very first line. Any comment prepended above it also yields 0 entries.
 *
 * Usage:
 *   node scripts/build.mjs [--offline]
 */

import { writeFile, readFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist');
const OUT_TXT = path.join(DIST, 'all.txt');
const OUT_META = path.join(DIST, 'meta.json');

const REPO = 'BlueSkyXN/AdGuardHomeRules';
const REF = 'master';
const REPO_RAW = `https://raw.githubusercontent.com/${REPO}/${REF}/`;
const UPSTREAM = REPO_RAW + 'all.txt';

// include target (as written in the list) -> replacement path in the same repo
// `null` means: this include can never be satisfied, drop the directive.
const INCLUDE_FIXES = new Map([
    ['nocoin-ublock.txt', 'Rules/NoCoin Filter List.txt'],
    ['cjx-ublock.txt', null],
]);

const INCLUDE_RE = /^!#include\s+(\S+)\s*$/;
const HEADER_RE = /^\s*\[Adblock Plus 2\.0\]\s*$/;

const TIMEOUT_MS = 180_000;

const stats = { replaced: 0, dropped: 0, kept: 0, includes: [] };

function log(...args) {
    console.log(new Date().toISOString(), ...args);
}

async function fetchText(url, timeoutMs = TIMEOUT_MS) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
        const res = await fetch(url, {
            signal: ctrl.signal,
            redirect: 'follow',
            headers: {
                'user-agent': 'ubo-list-mirror/1.0 (+github actions)',
                'cache-control': 'no-cache',
            },
        });
        if (res.ok === false) {
            throw new Error(`HTTP ${res.status} ${res.statusText} for ${url}`);
        }
        return await res.text();
    } finally {
        clearTimeout(timer);
    }
}

/**
 * Fetch one file out of the upstream repo.
 *
 * The Contents API is tried first: raw.githubusercontent.com can be answered
 * by an intercepting proxy / local mirror (this machine rewrites that host),
 * whereas api.github.com is not. Falls back to the raw host so the script
 * still works when only one of the two is reachable.
 */
async function fetchRepoFile(relPath) {
    const encoded = relPath.split('/').map(encodeURIComponent).join('/');
    const apiURL = `https://api.github.com/repos/${REPO}/contents/${encoded}?ref=${REF}`;
    const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';

    const headers = {
        'user-agent': 'ubo-list-mirror/1.0 (+github actions)',
        accept: 'application/vnd.github.raw',
    };
    if (token !== '') headers.authorization = `Bearer ${token}`;

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    try {
        const res = await fetch(apiURL, {
            signal: ctrl.signal,
            redirect: 'follow',
            headers,
        });
        if (res.ok) return await res.text();
        log(`WARN: contents API ${res.status} for ${relPath}, trying raw host`);
    } catch (err) {
        log(`WARN: contents API failed for ${relPath}: ${err.message}`);
    } finally {
        clearTimeout(timer);
    }

    return fetchText(REPO_RAW + relPath);
}

/**
 * Expand every `!#include` in `text`.
 * `seen` breaks include cycles (the NoCoin list includes itself).
 */
async function fixIncludes(text, depth = 0, seen = new Set()) {
    if (depth > 4) {
        log('WARN: include depth limit reached');
        return text;
    }
    const lines = text.split('\n');
    const out = [];

    for (const line of lines) {
        const m = INCLUDE_RE.exec(line);
        if (m === null) {
            out.push(line);
            continue;
        }

        const target = m[1].trim();
        const key = target.toLowerCase();

        if (seen.has(key)) {
            stats.kept += 1;
            stats.includes.push({ target, action: 'skipped-recursive', depth });
            out.push(`! [uBO-fixer] skipped recursive include: ${target}`);
            continue;
        }

        if (INCLUDE_FIXES.has(target) === false) {
            stats.kept += 1;
            stats.includes.push({ target, action: 'kept-unknown', depth });
            log(`WARN: unknown include kept as-is: ${target}`);
            out.push(line);
            continue;
        }

        const replacement = INCLUDE_FIXES.get(target);

        if (replacement === null) {
            stats.dropped += 1;
            stats.includes.push({ target, action: 'dropped', depth });
            out.push(`! [uBO-fixer] dropped missing include: ${target}`);
            continue;
        }

        const subURL = REPO_RAW + replacement;
        log(`include ${target} -> ${replacement} (depth ${depth})`);

        let subText;
        try {
            subText = await fetchRepoFile(replacement);
        } catch (err) {
            stats.dropped += 1;
            stats.includes.push({
                target,
                action: 'dropped-fetch-failed',
                depth,
                error: String(err && err.message ? err.message : err),
            });
            log(`WARN: include fetch failed, dropped: ${target}: ${err.message}`);
            out.push(`! [uBO-fixer] dropped unfetchable include: ${target}`);
            continue;
        }

        stats.replaced += 1;
        stats.includes.push({ target, replacement, action: 'expanded', depth });

        const nextSeen = new Set(seen);
        nextSeen.add(key);
        const expanded = await fixIncludes(subText, depth + 1, nextSeen);

        out.push(`! >>>>>>>> begin included list: ${target}`);
        out.push(expanded.replace(/\s+$/, ''));
        out.push(`! <<<<<<<< end included list: ${target}`);
    }

    return out.join('\n');
}

function buildDocument(raw, builtAt) {
    const nl = raw.indexOf('\n');
    const firstLine = nl === -1 ? raw : raw.slice(0, nl);
    const header = HEADER_RE.test(firstLine)
        ? firstLine
        : '[Adblock Plus 2.0]';
    const rest = HEADER_RE.test(firstLine)
        ? (nl === -1 ? '' : raw.slice(nl + 1))
        : raw;

    // Any `! Expires:` line from upstream would win over ours, so strip them.
    const cleaned = rest
        .split('\n')
        .filter((line) => /^!\s*Expires\s*:/i.test(line) === false)
        .join('\n');

    const preamble = [
        header,
        '! Title: BlueSkyXN AdGuardHomeRules all.txt (include-fixed)',
        `! [uBO-fixer] source: ${UPSTREAM}`,
        `! [uBO-fixer] built: ${builtAt}`,
        `! [uBO-fixer] includes replaced=${stats.replaced} dropped=${stats.dropped} kept=${stats.kept}`,
        '! Expires: 12 hours',
    ];

    return preamble.join('\n') + '\n' + cleaned.replace(/^\s+/, '');
}

function countRules(text) {
    let network = 0;
    let cosmetic = 0;
    let comments = 0;
    let includes = 0;
    const lines = text.split('\n');
    for (const line of lines) {
        if (line.length === 0) continue;
        if (INCLUDE_RE.test(line)) includes += 1;
        else if (line.startsWith('!') || line.startsWith('#') === false && line.startsWith('[')) comments += 1;
        else if (line.includes('##') || line.includes('#@#') || line.includes('#?#') || line.includes('#$#')) cosmetic += 1;
        else network += 1;
    }
    return { lines: lines.length - 1, network, cosmetic, comments, includes };
}

async function main() {
    const offline = process.argv.includes('--offline');
    const inputIdx = process.argv.indexOf('--input');
    const inputFile = inputIdx === -1 ? null : process.argv[inputIdx + 1];
    const builtAt = new Date().toISOString();

    await mkdir(DIST, { recursive: true });

    let raw;
    if (offline) {
        if (existsSync(OUT_TXT) === false) {
            throw new Error('--offline given but dist/all.txt does not exist');
        }
        log('offline mode: keeping existing dist/all.txt');
        return;
    }

    if (inputFile !== null) {
        log(`reading local file ${inputFile}`);
        raw = await readFile(inputFile, 'utf8');
    } else {
        log(`fetching ${UPSTREAM}`);
        try {
            raw = await fetchRepoFile('all.txt');
        } catch (err) {
            if (existsSync(OUT_TXT)) {
                log(`ERROR: upstream fetch failed (${err.message}); keeping previous dist/all.txt`);
                process.exitCode = 0;
                return;
            }
            throw err;
        }
    }

    log(`got ${raw.length} bytes`);
    if (raw.startsWith('<!DOCTYPE') || raw.startsWith('<html')) {
        throw new Error('upstream returned HTML, not a filter list');
    }

    const fixed = await fixIncludes(raw);
    const doc = buildDocument(fixed, builtAt);

    const counts = countRules(doc);
    if (counts.includes !== 0) {
        throw new Error(`refusing to publish: ${counts.includes} unhandled #include left`);
    }
    if (counts.lines < 1000) {
        throw new Error(`refusing to publish: only ${counts.lines} lines`);
    }

    await writeFile(OUT_TXT, doc, 'utf8');

    const meta = {
        builtAt,
        source: UPSTREAM,
        bytes: Buffer.byteLength(doc, 'utf8'),
        firstLine: doc.slice(0, doc.indexOf('\n')),
        stats: {
            replaced: stats.replaced,
            dropped: stats.dropped,
            kept: stats.kept,
        },
        includes: stats.includes,
        counts,
    };
    await writeFile(OUT_META, JSON.stringify(meta, null, 2) + '\n', 'utf8');

    log(
        `wrote dist/all.txt  bytes=${meta.bytes}  lines=${counts.lines}  ` +
        `network=${counts.network}  cosmetic=${counts.cosmetic}  includes=${counts.includes}`
    );
    log(`includes: replaced=${stats.replaced} dropped=${stats.dropped} kept=${stats.kept}`);
}

main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
});
