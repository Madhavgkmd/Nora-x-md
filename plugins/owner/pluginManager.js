const axios = require('axios');
const fs = require('fs-extra');
const path = require('path');
const util = require('util');
const vm = require('vm');
const { getSection, saveSection, onSync } = require('../../lib/dbSync');
const noraLib = require('../../lib/nora');

// Security switches (keep false unless you fully trust sudo users with server/env access)
const ALLOW_SUDO_EVAL = false;
const ALLOW_SUDO_PLUGIN = false;

const DB_KEY = 'custom_plugins';
const ROOT_DIR = path.join(__dirname, '../..');
const CUSTOM_DIR = path.join(__dirname, '../custom');
const MAX_PLUGIN_BYTES = 250 * 1024; // 250 KB cap (256 MiB RAM friendly)
const MAX_GIST_FILES = 5;
const RESERVED_CMDS = new Set(['plugin', 'plugins', 'delplugin', 'rmplugin', 'addplugin', 'plist', 'pluginlist', 'antigroup']);
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

let customStore = normalizeStore(getSection(DB_KEY, {}));

function normalizeStore(raw) {
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw } : {};
}

function saveStore() {
    saveSection(DB_KEY, customStore);
}

function sanitizePluginName(rawName) {
    const base = String(rawName || '')
        .replace(/\.js$/i, '')
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 40);
    return base || `plugin_${Date.now()}`;
}

function stripCodeFences(text) {
    const s = String(text || '').trim();
    const m = s.match(/^```(?:js|javascript|cjs)?\s*\r?\n([\s\S]*?)\r?\n?```$/i);
    return m ? m[1].trim() : s;
}

function normalizePluginCode(rawCode) {
    let code = stripCodeFences(rawCode);
    code = code.replace(/require\s*\(\s*(['"`])(?:\.\.?\/)+lib\/nora(?:\.js)?\1\s*\)/g, "require('../../lib/nora')");
    code = code.replace(/require\s*\(\s*(['"`])(?:\.\.?\/)+lib\/dbSync(?:\.js)?\1\s*\)/g, "require('../../lib/dbSync')");
    code = code.replace(/require\s*\(\s*(['"`])(?:\.\.?\/)+config(?:\.js)?\1\s*\)/g, "require('../../config')");
    return code;
}

function ensureNoraImport(code) {
    if (!/\bNora\s*\(/.test(code)) return code;
    const hasDecl = /\b(const|let|var)\s*(?:\{[^}]*\bNora\b[^}]*\}|\bNora\b)/.test(code);
    if (hasDecl) return code;
    return `const { Nora, mode } = require('../../lib/nora');\n\n${code}`;
}

function sandboxRequire(mod) {
    const m = String(mod || '').trim();
    if (/(?:^|\/)lib\/nora(?:\.js)?$/i.test(m)) return noraLib;
    if (/(?:^|\/)lib\/dbSync(?:\.js)?$/i.test(m)) return require(path.join(ROOT_DIR, 'lib/dbSync'));
    if (/(?:^|\/)config(?:\.js)?$/i.test(m)) return require(path.join(ROOT_DIR, 'config'));
    if (m.startsWith('./') || m.startsWith('../')) {
        const cleaned = m.replace(/^(?:\.\.?\/)+/, '');
        return require(path.join(ROOT_DIR, cleaned));
    }
    return require(m);
}

function extractRawText(rawMsg) {
    let cur = rawMsg;
    for (let i = 0; i < 6 && cur; i++) {
        if (cur.ephemeralMessage?.message) cur = cur.ephemeralMessage.message;
        else if (cur.deviceSentMessage?.message) cur = cur.deviceSentMessage.message;
        else break;
    }
    return cur?.conversation || cur?.extendedTextMessage?.text || '';
}

function getCommandMap() {
    return global.noraCommands && typeof global.noraCommands.set === 'function'
        ? global.noraCommands
        : null;
}

function snapshotCommands(names) {
    const map = getCommandMap();
    const snap = new Map();
    if (!map) return snap;
    for (const k of names) {
        if (map.has(k)) snap.set(k, map.get(k));
    }
    return snap;
}

function restoreSnapshot(snap) {
    const map = getCommandMap();
    if (!map || !snap) return;
    for (const [k, v] of snap) {
        map.set(k, v);
    }
}

function unregisterCommandNames(names) {
    const map = getCommandMap();
    if (!map || !Array.isArray(names)) return;
    for (const k of names) {
        if (RESERVED_CMDS.has(k)) continue;
        if (map.has(k)) map.delete(k);
    }
}

function registerExportedPlugin(exported, defaultCategory = 'custom') {
    const map = getCommandMap();
    const added = [];
    if (!map || !exported) return added;

    const list = Array.isArray(exported) ? exported : [exported];
    for (const cmd of list) {
        if (!cmd || typeof cmd !== 'object') continue;
        const name = String(cmd.command || cmd.name || '').toLowerCase().trim();
        if (!name || typeof cmd.execute !== 'function') continue;

        cmd.category = cmd.category || defaultCategory;
        const aliases = (cmd.aliases || cmd.alias || [])
            .map((a) => String(a).toLowerCase().trim())
            .filter(Boolean);

        map.set(name, cmd);
        added.push(name);
        for (const a of aliases) {
            map.set(a, cmd);
            added.push(a);
        }
    }
    return [...new Set(added)];
}

async function installCodeToCustom(safeName, rawCode, meta = {}) {
    await fs.ensureDir(CUSTOM_DIR);
    const code = ensureNoraImport(normalizePluginCode(rawCode));

    if (Buffer.byteLength(code, 'utf8') > MAX_PLUGIN_BYTES) {
        throw new Error(`Plugin too large (max ${MAX_PLUGIN_BYTES / 1024} KB).`);
    }

    // Syntax check BEFORE touching disk or live commands
    new vm.Script(code, { filename: `${safeName}.js` });

    const fileName = `${safeName}.js`;
    const filePath = path.join(CUSTOM_DIR, fileName);
    const prevCode = (await fs.pathExists(filePath)) ? await fs.readFile(filePath, 'utf8') : null;
    const prevEntry = customStore[safeName] || null;
    const prevSnap = snapshotCommands([...RESERVED_CMDS, ...(prevEntry?.commands || [])]);

    await fs.writeFile(filePath, code, 'utf8');

    let registeredNames = [];
    let primaryCmd = '';
    let aliases = [];

    try {
        try { delete require.cache[require.resolve(filePath)]; } catch {}

        // Remove old commands belonging to this plugin before reloading
        if (prevEntry?.commands?.length) {
            unregisterCommandNames(prevEntry.commands);
        }

        noraLib.beginCapture();
        let exported;
        try {
            exported = require(filePath);
        } finally {
            const captured = noraLib.endCapture();
            for (const c of captured) {
                registeredNames.push(c.pattern, ...(c.aliases || []));
                if (!primaryCmd) {
                    primaryCmd = c.pattern;
                    aliases = c.aliases || [];
                }
            }
        }

        const exportedNames = registerExportedPlugin(exported, 'custom');
        registeredNames = [...new Set([...registeredNames, ...exportedNames])];

        if (registeredNames.length === 0) {
            throw new Error('No command found! Use `Nora({ pattern: "..." }, async (m) => ...)` or `module.exports = { command: "...", execute(...) }`.');
        }

        const blocked = registeredNames.filter((n) => RESERVED_CMDS.has(n));
        if (blocked.length > 0) {
            throw new Error(`Cannot overwrite core command(s): ${blocked.join(', ')}`);
        }

        if (!primaryCmd) {
            primaryCmd = exportedNames[0] || safeName;
            aliases = exportedNames.slice(1);
        }

        customStore[safeName] = {
            fileName,
            code,
            commands: registeredNames,
            primary: primaryCmd,
            aliases,
            source: meta.source || 'gist',
            url: meta.url || '',
            updatedAt: Date.now()
        };
        saveStore();

        return customStore[safeName];
    } catch (err) {
        // Clean rollback on failure
        unregisterCommandNames(registeredNames);
        restoreSnapshot(prevSnap);
        try {
            if (prevCode !== null) await fs.writeFile(filePath, prevCode, 'utf8');
            else await fs.remove(filePath);
        } catch {}
        try { delete require.cache[require.resolve(filePath)]; } catch {}
        throw err;
    }
}

// Restore plugins from MongoDB sync if container filesystem was wiped on redeploy
async function syncCustomPluginsFromDb(fresh) {
    customStore = normalizeStore(fresh);
    await fs.ensureDir(CUSTOM_DIR);
    const map = getCommandMap();

    for (const [safeName, entry] of Object.entries(customStore)) {
        if (!entry?.code || typeof entry.code !== 'string') continue;
        const filePath = path.join(CUSTOM_DIR, entry.fileName || `${safeName}.js`);
        const diskCode = (await fs.pathExists(filePath)) ? await fs.readFile(filePath, 'utf8') : null;
        const alreadyLoaded = Array.isArray(entry.commands) && entry.commands.length > 0 && map && entry.commands.every((k) => map.has(k));

        if (diskCode === entry.code && alreadyLoaded) continue;

        try {
            new vm.Script(entry.code, { filename: `${safeName}.js` });
            await fs.writeFile(filePath, entry.code, 'utf8');
            try { delete require.cache[require.resolve(filePath)]; } catch {}
            noraLib.beginCapture();
            let exported;
            try {
                exported = require(filePath);
            } finally {
                noraLib.endCapture();
            }
            registerExportedPlugin(exported, 'custom');
        } catch (err) {
            console.error(`❌ [PLUGIN SYNC] Failed restoring ${safeName}:`, err.message);
        }
    }
}

onSync(DB_KEY, (fresh) => {
    syncCustomPluginsFromDb(fresh).catch(() => {});
});

// ==========================================
// 🌐 STRICT GITHUB GIST-ONLY FETCHER
// ==========================================
function parseStrictGistUrl(rawUrl) {
    let parsed;
    try {
        parsed = new URL(String(rawUrl || '').trim());
    } catch {
        return { ok: false, reason: 'Invalid URL format!' };
    }

    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        return { ok: false, reason: 'Only HTTPS/HTTP GitHub Gist links are allowed!' };
    }

    const host = parsed.hostname.toLowerCase();
    if (host !== 'gist.github.com' && host !== 'gist.githubusercontent.com') {
        if (host === 'github.com' || host === 'raw.githubusercontent.com') {
            return {
                ok: false,
                reason: 'Regular GitHub repo links are NOT allowed!\nUse a *GitHub Gist* link (`https://gist.github.com/...`).'
            };
        }
        return {
            ok: false,
            reason: 'Only *GitHub Gist* links (`gist.github.com` / `gist.githubusercontent.com`) are allowed!'
        };
    }

    const parts = parsed.pathname.split('/').filter(Boolean);
    if (!parts.length) {
        return { ok: false, reason: 'Gist ID missing in URL!' };
    }

    const hashFile = parsed.hash && parsed.hash.startsWith('#file-')
        ? parsed.hash.slice('#file-'.length).toLowerCase()
        : '';

    if (host === 'gist.githubusercontent.com') {
        const fileName = parts[parts.length - 1] || 'gist_plugin.js';
        return { ok: true, mode: 'direct-raw', rawUrl: parsed.toString(), fileName, hashFile };
    }

    // Direct raw file link on gist.github.com (e.g. /user/<id>/raw/<rev>/file.js)
    const rawIdx = parts.indexOf('raw');
    if (rawIdx !== -1 && parts.length >= rawIdx + 2) {
        return {
            ok: true,
            mode: 'direct-raw',
            rawUrl: parsed.toString(),
            fileName: parts[parts.length - 1] || 'gist_plugin.js',
            hashFile
        };
    }

    // gist.github.com/<id> OR gist.github.com/<user>/<id>[/raw]
    const gistId = rawIdx === 2 ? parts[1] : (parts.length === 1 ? parts[0] : parts[1]);
    if (!gistId || !/^[a-z0-9]+$/i.test(gistId)) {
        return { ok: false, reason: 'Could not find a valid Gist ID in that link!' };
    }

    const rawFallback = rawIdx !== -1
        ? parsed.toString()
        : `https://gist.github.com/${parts.slice(0, parts.length === 1 ? 1 : 2).join('/')}/raw`;

    return { ok: true, mode: 'gist-api', gistId, rawFallback, hashFile, originalUrl: parsed.toString() };
}

function matchGistHashFile(filename, hashFile) {
    if (!hashFile) return true;
    const norm = String(filename || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    return norm === hashFile;
}

async function fetchGistPluginFiles(info) {
    const headers = {
        'User-Agent': 'Nora-X-MD-Bot',
        'Accept': 'application/vnd.github+json'
    };

    if (info.mode === 'direct-raw') {
        const res = await axios.get(info.rawUrl, {
            responseType: 'text',
            timeout: 20000,
            maxContentLength: MAX_PLUGIN_BYTES,
            headers
        });
        const code = typeof res.data === 'string' ? res.data : String(res.data || '');
        if (/^\s*<!doctype|^\s*<html/i.test(code)) {
            throw new Error('Gist returned HTML instead of JS code.');
        }
        return [{ fileName: info.fileName, code }];
    }

    // Official GitHub Gist API first (supports multi-file gists & `#file-...`)
    try {
        const apiRes = await axios.get(`https://api.github.com/gists/${info.gistId}`, {
            timeout: 20000,
            headers
        });
        const filesObj = apiRes.data?.files || {};
        const allEntries = Object.values(filesObj).filter(Boolean);
        if (!allEntries.length) throw new Error('Gist has no files.');

        let picked = info.hashFile
            ? allEntries.filter((f) => matchGistHashFile(f.filename, info.hashFile))
            : allEntries.filter((f) => /\.js$/i.test(f.filename || ''));

        if (!picked.length && allEntries.length === 1) {
            picked = allEntries;
        }
        if (!picked.length) {
            throw new Error('No `.js` plugin file found in that Gist.');
        }

        const results = [];
        for (const f of picked.slice(0, MAX_GIST_FILES)) {
            let code = f.content || '';
            if (f.truncated || !code) {
                const rawHost = new URL(f.raw_url).hostname.toLowerCase();
                if (rawHost !== 'gist.githubusercontent.com') {
                    throw new Error('Blocked non-Gist raw redirect.');
                }
                const rawRes = await axios.get(f.raw_url, {
                    responseType: 'text',
                    timeout: 20000,
                    maxContentLength: MAX_PLUGIN_BYTES,
                    headers
                });
                code = typeof rawRes.data === 'string' ? rawRes.data : String(rawRes.data || '');
            }
            if (code.trim()) {
                results.push({ fileName: f.filename || `${info.gistId}.js`, code });
            }
        }
        if (results.length) return results;
    } catch (apiErr) {
        // Fallback to direct Gist `/raw` URL on API rate limit (403/429)
        if (apiErr?.response?.status !== 403 && apiErr?.response?.status !== 429) {
            if (/No `\.js`|no files|Blocked non-Gist/i.test(apiErr.message || '')) throw apiErr;
        }
    }

    const rawRes = await axios.get(info.rawFallback, {
        responseType: 'text',
        timeout: 20000,
        maxContentLength: MAX_PLUGIN_BYTES,
        headers
    });
    const code = typeof rawRes.data === 'string' ? rawRes.data : String(rawRes.data || '');
    if (/^\s*<!doctype|^\s*<html/i.test(code)) {
        throw new Error('Could not fetch raw JS from Gist.');
    }
    return [{ fileName: `${info.gistId}.js`, code }];
}

// ==========================================
// ⚡ `>code` LIVE CONNECTOR & EVAL (Owner Only)
// ==========================================
async function handleEvalBefore(sock, msg, ctx) {
    const allowed = ALLOW_SUDO_EVAL ? ctx.isOwner : ctx.isDirectOwner;
    if (!allowed) return false;

    const rawText = extractRawText(msg.message);
    if (!rawText || !rawText.trimStart().startsWith('>')) return false;

    const rawCode = stripCodeFences(rawText.trimStart().slice(1).trim());
    if (!rawCode) return false;

    const from = ctx.from;
    const map = getCommandMap();

    const looksLikeNora = /\bNora\s*\(/.test(rawCode);
    const hasNoraDecl = /\b(const|let|var)\s*(?:\{[^}]*\bNora\b[^}]*\}|\bNora\b)/.test(rawCode);
    const execCode = looksLikeNora && !hasNoraDecl
        ? `const { Nora, mode } = require('../../lib/nora');\n${rawCode}`
        : rawCode;

    // Validate syntax first
    try {
        new vm.Script(`(async () => {\n${execCode}\n})()`);
    } catch (synErr) {
        await sock.sendMessage(from, { text: `❌ *Syntax Error:*\n\`\`\`${synErr.message}\`\`\`` }, { quoted: msg });
        return true;
    }

    const coreSnap = snapshotCommands(RESERVED_CMDS);
    let captured = [];
    let evalResult;

    try {
        noraLib.beginCapture();
        try {
            if (looksLikeNora) {
                const fn = new AsyncFunction('require', 'sock', 'msg', 'ctx', 'commands', execCode);
                evalResult = await fn(sandboxRequire, sock, msg, ctx, map);
            } else {
                // Single-expression auto-return (e.g. `>2+2`, `>commands.size`)
                let fn;
                try {
                    new vm.Script(`(async () => { return (\n${rawCode}\n); })()`);
                    fn = new AsyncFunction('require', 'sock', 'msg', 'ctx', 'commands', `return (\n${rawCode}\n);`);
                } catch {
                    fn = new AsyncFunction('require', 'sock', 'msg', 'ctx', 'commands', rawCode);
                }
                evalResult = await fn(sandboxRequire, sock, msg, ctx, map);
            }
        } finally {
            captured = noraLib.endCapture();
        }
    } catch (err) {
        restoreSnapshot(coreSnap);
        await sock.sendMessage(from, { text: `❌ *Error:*\n\`\`\`${err?.message || err}\`\`\`` }, { quoted: msg });
        return true;
    }

    // If `Nora(...)` registered command(s), persist cleanly to disk + MongoDB
    if (captured.length > 0) {
        const allNames = captured.flatMap((c) => [c.pattern, ...(c.aliases || [])]);
        const blocked = allNames.filter((n) => RESERVED_CMDS.has(n));
        if (blocked.length > 0) {
            restoreSnapshot(coreSnap);
            await sock.sendMessage(from, { text: `❌ *Blocked:* Cannot overwrite core command(s): ${blocked.join(', ')}` }, { quoted: msg });
            return true;
        }

        const primary = captured[0].pattern;
        const safeName = sanitizePluginName(primary);
        const saveCode = ensureNoraImport(normalizePluginCode(rawCode));

        let savedNote = 'Live only';
        try {
            new vm.Script(saveCode, { filename: `${safeName}.js` });
            await fs.ensureDir(CUSTOM_DIR);
            await fs.writeFile(path.join(CUSTOM_DIR, `${safeName}.js`), saveCode, 'utf8');
            customStore[safeName] = {
                fileName: `${safeName}.js`,
                code: saveCode,
                commands: [...new Set(allNames)],
                primary,
                aliases: captured[0].aliases || [],
                source: 'eval',
                url: '',
                updatedAt: Date.now()
            };
            saveStore();
            savedNote = `Saved (\`plugins/custom/${safeName}.js\`)`;
        } catch (saveErr) {
            savedNote = `Live only (save failed: ${saveErr.message})`;
        }

        const aliasText = captured[0].aliases?.length ? captured[0].aliases.join(', ') : 'None';
        await sock.sendMessage(
            from,
            {
                text:
                    `✅ *Plugin Connected!*\n` +
                    `• *Command:* \`${ctx.activeSettings?.prefix || '.'}${primary}\`\n` +
                    `• *Aliases:* ${aliasText}\n` +
                    `• *Status:* ${savedNote}`
            },
            { quoted: msg }
        );
        return true;
    }

    // Standard eval output
    const out = typeof evalResult === 'string'
        ? evalResult
        : util.inspect(evalResult, { depth: 2 });
    await sock.sendMessage(
        from,
        { text: String(out).slice(0, 3500) },
        { quoted: msg }
    );
    return true;
}

// ==========================================
// 📦 `.plugin` / `.plugins` / `.delplugin` COMMANDS
// ==========================================
async function handlePluginCmd(sock, msg, args, { reply, isOwner, isDirectOwner, prefix }) {
    const allowed = ALLOW_SUDO_PLUGIN ? isOwner : isDirectOwner;
    if (!allowed) {
        return reply('⚠️ *Only Bot Owner can install or manage plugins!*');
    }

    const p = prefix || '.';
    const sub = (args[0] || '').toLowerCase().trim();
    const from = msg.key.remoteJid;

    if (!sub || sub === 'help') {
        return reply(
            `╭━━〔 *🧩 ɴᴏʀᴀ ᴘʟᴜɢɪɴ ᴍᴀɴᴀɢᴇʀ* 〕━━╮\n` +
            `• \`${p}plugin <gist-url>\` — Install from GitHub Gist ONLY\n` +
            `• \`${p}plugins\` — List installed custom plugins\n` +
            `• \`${p}delplugin <name>\` — Delete a custom plugin\n` +
            `• \`${p}plugin code <name>\` — View saved plugin code\n` +
            `• \`><code>\` — Connect \`Nora({...})\` plugin live in chat\n` +
            `╰━━━━━━━━━━━━━━━━━━━━━━╯\n\n` +
            `_Note: Regular GitHub repo links are blocked — Gist links only._`
        );
    }

    if (sub === 'list') {
        const entries = Object.entries(customStore);
        if (!entries.length) {
            return reply(`ℹ️ *No custom plugins installed yet.*\n_Add one with \`${p}plugin <gist-url>\` or \`><code>\`._`);
        }
        const lines = entries.map(([name, info], i) => {
            const cmdList = info.primary || info.commands?.[0] || name;
            return `*${i + 1}.* \`${name}.js\` — \`${p}${cmdList}\` [${String(info.source || 'custom').toUpperCase()}]`;
        }).join('\n');

        return reply(
            `╭━━〔 *🧩 ᴄᴜꜱᴛᴏᴍ ᴘʟᴜɢɪɴꜱ (${entries.length})* 〕━━╮\n\n` +
            `${lines}\n\n` +
            `_Delete: \`${p}delplugin <name>\` | View: \`${p}plugin code <name>\`_`
        );
    }

    if (sub === 'del' || sub === 'delete' || sub === 'remove' || sub === 'rm') {
        const target = sanitizePluginName(args[1] || '');
        if (!args[1] || !customStore[target]) {
            return reply(`⚠️ *Plugin not found!* Check \`${p}plugins\`.`);
        }
        const entry = customStore[target];
        unregisterCommandNames(entry.commands || []);
        const filePath = path.join(CUSTOM_DIR, entry.fileName || `${target}.js`);
        await fs.remove(filePath).catch(() => {});
        try { delete require.cache[require.resolve(filePath)]; } catch {}
        delete customStore[target];
        saveStore();
        return reply(`🗑️ *Removed custom plugin:* \`${target}.js\``);
    }

    if (sub === 'code' || sub === 'view') {
        const target = sanitizePluginName(args[1] || '');
        if (!args[1] || !customStore[target]) {
            return reply(`⚠️ *Plugin not found!* Check \`${p}plugins\`.`);
        }
        const code = String(customStore[target].code || '').slice(0, 3200);
        return reply(`*📄 ${target}.js*\n\`\`\`${code}\`\`\``);
    }

    // Install from URL (STRICT GitHub Gist only!)
    const urlCandidate = args[0].trim();
    const parsed = parseStrictGistUrl(urlCandidate);
    if (!parsed.ok) {
        return reply(`❌ *Rejected:* ${parsed.reason}`);
    }

    await sock.sendMessage(from, { react: { text: '⏳', key: msg.key } });
    try {
        const files = await fetchGistPluginFiles(parsed);
        const installed = [];

        for (const f of files) {
            const safeName = sanitizePluginName(f.fileName);
            const saved = await installCodeToCustom(safeName, f.code, {
                source: 'gist',
                url: urlCandidate
            });
            installed.push(saved);
        }

        await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
        const summary = installed.map((it) => {
            const aliasStr = it.aliases?.length ? ` (${it.aliases.join(', ')})` : '';
            return `• \`${it.fileName}\` → \`${p}${it.primary}\`${aliasStr}`;
        }).join('\n');

        return reply(
            `✅ *Gist Plugin Installed & Connected!*\n\n${summary}\n\n` +
            `_Saved to disk & synced to MongoDB (persists on restart)._`
        );
    } catch (err) {
        await sock.sendMessage(from, { react: { text: '❌', key: msg.key } });
        return reply(`❌ *Plugin Install Failed:* ${err.message}`);
    }
}

module.exports = [
    {
        command: 'plugin',
        aliases: ['addplugin', 'gistplugin'],
        category: 'owner',
        before: handleEvalBefore,
        execute: handlePluginCmd
    },
    {
        command: 'plugins',
        aliases: ['pluginlist', 'plist'],
        category: 'owner',
        execute(sock, msg, args, ctx) {
            return handlePluginCmd(sock, msg, ['list'], ctx);
        }
    },
    {
        command: 'delplugin',
        aliases: ['rmplugin', 'removeplugin'],
        category: 'owner',
        execute(sock, msg, args, ctx) {
            return handlePluginCmd(sock, msg, ['del', ...args], ctx);
        }
    }
];
