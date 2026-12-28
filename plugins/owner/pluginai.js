// File: plugins/owner/pluginai.js
const axios = require('axios');
const vm = require('vm');
const { getSection, saveSection, onSync } = require('../../lib/dbSync');

// Security switch: false = direct Owner & Bot number only (matches pluginManager.js)
// Set to true only if you want Sudo users to access PluginAI as well
const ALLOW_SUDO = false;

const API_BASES = [
    (process.env.NORA_API || 'https://nora-api-3u2w.onrender.com').replace(/\/+$/, ''),
    (process.env.KIRAXMD_API || 'https://kiraxmd-api.onrender.com').replace(/\/+$/, '')
].filter((v, i, a) => v && a.indexOf(v) === i);

const GPT4_MODELS = ['2.3', '4.3', '5.6', '8.8', '12', '33', '98'];
const DEFAULT_GPT4_MODEL = '5.6';

const STORE_KEY = 'pluginai_store';
const META_CACHE_TTL_MS = 30 * 1000;
const MAX_USERS = 60;
const MAX_STORED_CHARS = 1800;
const MAX_HISTORY_ITEM_CHARS = 700;
const MAX_ENCODED_FULL = 4800;
const MAX_ENCODED_COMPACT = 2200;
const MAX_REPLY_CHUNK = 3800;
const MAX_BOT_MSG_IDS = 200;
const DEFAULT_MAX_MESSAGES = 20;
const MIN_HISTORY_MESSAGES = 8;
const MAX_HISTORY_MESSAGES = 40;
const API_TIMEOUT_MS = 35000;
const FALLBACK_TIMEOUT_MS = 22000;
const TEST_TIMEOUT_MS = 18000;
const PROBE_TIMEOUT_MS = 10000;

// Compact, accurate NORA X MD architecture + API/JSON plugin builder spec
const NORA_FULL_SPEC = [
    'You are the dedicated advanced plugin developer AI for NORA X MD (Node.js CommonJS WhatsApp bot using @whiskeysockets/baileys, ~256 MiB RAM Linux container).',
    'STRICT SCOPE: Answer ONLY questions about creating, editing, debugging, or explaining NORA X MD plugins and architecture. If asked unrelated casual chat, briefly reply to use `.chatbot`.',
    'Never mention any other bot name or external creator name, even as an example. Never output HTML tags like <badge>.',
    '',
    'NORA X MD ARCHITECTURE:',
    '- index.js: Baileys socket init, MongoDB session restore, forwards messages.upsert to handlers.js.',
    '- handlers.js: Auto-loads plugins/ and subfolders. Exports global.noraCommands (Map) & global.noraConfig. Hooks: execute(sock,msg,args,ctx), before(sock,msg,ctx), watch(sock,msg,ctx).',
    '- ctx in execute: { reply, prefix, activeSettings, commands, from, sender, senderNumber, isOwner, isDirectOwner, isSudo, isGroup, config, footerText }.',
    '- lib/dbSync.js: getSection(key, defaultObj), saveSection(key, data), onSync(key, cb) -> persists to nora_database.json + MongoDB.',
    '- lib/nora.js (lowercase n): exports { Nora, mode, beginCapture, endCapture }.',
    '  Nora({ pattern, alias, fromMe, desc, type }, async (m, match) => { ... })',
    '  fromMe: mode follows public/private; fromMe: true restricts to owner/sudo.',
    '  m helpers: m.sock, m.msg, m.from, m.sender, m.senderNumber, m.isGroup, m.isOwner, m.isDirectOwner, m.isSudo, m.prefix, m.args, m.match, m.text, m.commands, m.config, m.reply_message (null or { msg, text, sender, stanzaId, isImage, isVideo, isAudio, isSticker, isDocument }), await m.reply(text, { noFooter, mentions }) -> returns sent with sent.edit(newText) & sent.delete(), await m.react(emoji).',
    '- Installed packages only (no new npm deps): axios, fs-extra, os, path, child_process, util, vm, ffmpeg-static, @whiskeysockets/baileys (downloadContentFromMessage, jidNormalizedUser). Keep RAM light.',
    '',
    'API & JSON PLUGIN RULES (MULTI-ADVANCED):',
    '- When user gives an API URL and/or JSON response, inspect EVERY field in the JSON carefully and map the exact keys (e.g., data.result, data.url, arrays, nested objects).',
    '- Use `const axios = require("axios");` with `encodeURIComponent(query)` and `timeout: 30000`.',
    '- Support multiple commands in one file if user gives multiple endpoints/types (multiple `Nora({...})` blocks or `module.exports = [...]` when requested).',
    '- Detect media URLs in JSON: send images with `m.sock.sendMessage(m.from, { image: { url }, caption }, { quoted: m.msg })`, videos with `{ video: { url }, mimetype: "video/mp4", caption }`, audio with `{ audio: { url }, mimetype: "audio/mpeg" }`, documents with `{ document: { url }, mimetype, fileName, caption }`.',
    '- Always include input validation (fallback to `m.reply_message?.text`), `await m.react("⏳")` -> `✅` / `❌`, clean stylish WhatsApp formatting, and safe `try/catch` error handling.',
    '',
    'OUTPUT RULES:',
    '- Default: clean single-file Nora({...}) plugin starting with: const { Nora, mode } = require("../lib/nora"); (pluginManager auto-adjusts path to ../../lib/nora).',
    '- Exact casing REQUIRED: `Nora` (capital N), `fromMe` (capital M), `m.senderNumber`, `m.isGroup`, `m.isOwner`, `m.isDirectOwner`, `m.isSudo`, `lib/nora` (lowercase).',
    '- Only use module.exports = { command, aliases, category, execute, before/watch } or module.exports = [...] when user explicitly asks for hooks or a standalone plugins/<folder>/ file.',
    '- End with a 1-line note: paste with leading `>` to install live, then run `.cmdname`.'
].join('\n');

const NORA_COMPACT_SPEC = [
    'NORA X MD advanced plugin dev AI (plugin/API questions only; no other bot/creator names; no <badge> tags).',
    'Format: const axios = require("axios"); const { Nora, mode } = require("../lib/nora");',
    'Nora({ pattern: "cmd", alias: [], fromMe: mode, desc: "...", type: "utility" }, async (m, match) => { /* m.reply, m.react, m.reply_message?.text, m.sock.sendMessage */ });',
    'If API URL/JSON is provided, map exact JSON keys, send media via m.sock.sendMessage if URLs are images/videos/audio, support multi-commands if multiple endpoints exist, wrap in try/catch.',
    'Exact casing: Nora, fromMe, m.senderNumber, m.isGroup, m.isOwner, lib/nora. Install with `>code`, run with `.cmd`.'
].join('\n');

const NORA_TINY_SPEC = 'Reply with a clean NORA X MD JS plugin using: const axios = require("axios"); const { Nora, mode } = require("../lib/nora"); Nora({ pattern: "cmd", fromMe: mode, desc: "...", type: "utility" }, async (m, match) => { ... }); Map exact JSON keys if API/JSON is given. Keep exact casing (Nora, fromMe, lib/nora). Run with .cmdname.';

const DEFAULT_STORE = {
    enabled: true,
    primaryApi: 'gpt4',
    model: DEFAULT_GPT4_MODEL,
    maxMessages: DEFAULT_MAX_MESSAGES,
    histories: {}
};

function isAllowed(ctx) {
    return Boolean(ALLOW_SUDO ? ctx?.isOwner : ctx?.isDirectOwner);
}

function clampInt(val, min, max, fallback) {
    const n = parseInt(val, 10);
    if (Number.isNaN(n)) return fallback;
    return Math.max(min, Math.min(max, n));
}

function isBogusClockReply(text, userPrompt = '') {
    const t = String(text || '').trim();
    const isClockOnly = /^(?:[^\w\n]{0,4}\s*)?current\s+time\s*\(\s*utc\s*\)\s*:\s*\d{1,2}:\d{2}(?::\d{2})?\s*$/i.test(t);
    if (isClockOnly) return true;
    const asksTime = /\b(time|clock|utc|ist|date|day|today)\b/i.test(String(userPrompt || ''));
    if (asksTime) return false;
    return /current\s+time\s*\(\s*utc\s*\)\s*:\s*\d{1,2}:\d{2}/i.test(t) && t.length < 120;
}

function normalizeStore(raw) {
    const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const api = String(r.primaryApi || 'gpt4').toLowerCase();
    const rawModel = typeof r.model === 'string' && r.model.trim() ? r.model.trim() : DEFAULT_GPT4_MODEL;
    const out = {
        enabled: r.enabled !== undefined ? Boolean(r.enabled) : true,
        primaryApi: api === 'gemini' ? 'gemini' : 'gpt4',
        model: GPT4_MODELS.includes(rawModel) ? rawModel : DEFAULT_GPT4_MODEL,
        maxMessages: clampInt(r.maxMessages, MIN_HISTORY_MESSAGES, MAX_HISTORY_MESSAGES, DEFAULT_MAX_MESSAGES),
        histories: {}
    };

    if (r.histories && typeof r.histories === 'object') {
        for (const [k, entry] of Object.entries(r.histories)) {
            if (!entry || !Array.isArray(entry.messages)) continue;
            const msgs = entry.messages
                .filter((m) => (
                    m &&
                    (m.role === 'user' || m.role === 'assistant') &&
                    typeof m.text === 'string' &&
                    m.text.trim() &&
                    !(m.role === 'assistant' && isBogusClockReply(m.text))
                ))
                .slice(-out.maxMessages)
                .map((m) => ({
                    role: m.role,
                    text: m.text.slice(0, MAX_STORED_CHARS),
                    ts: Number(m.ts) || Date.now()
                }));
            if (msgs.length) {
                out.histories[k] = {
                    updatedAt: Number(entry.updatedAt) || msgs[msgs.length - 1].ts,
                    messages: msgs
                };
            }
        }
    }

    return out;
}

let store = normalizeStore(getSection(STORE_KEY, DEFAULT_STORE));

onSync(STORE_KEY, (fresh) => {
    if (fresh && typeof fresh === 'object') {
        store = normalizeStore(fresh);
    }
});

function saveStore() {
    saveSection(STORE_KEY, store);
}

// Shared Set so chatbot.js ignores swipe-replies to pluginai outputs
const botMsgIds = new Set();
global.noraPluginAiMsgIds = botMsgIds;
const activeUsers = new Set();
const groupMetaCache = new Map();

function trackBotMsgId(sent) {
    const id = sent?.key?.id;
    if (!id) return;
    botMsgIds.add(String(id));
    if (botMsgIds.size > MAX_BOT_MSG_IDS) {
        botMsgIds.delete(botMsgIds.values().next().value);
    }
}

const cleanDigits = (val) => String(val || '').split('@')[0].split(':')[0].replace(/\D/g, '');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function unwrapMsg(m) {
    let cur = m;
    for (let i = 0; i < 8 && cur; i++) {
        if (cur.deviceSentMessage?.message) cur = cur.deviceSentMessage.message;
        else if (cur.ephemeralMessage?.message) cur = cur.ephemeralMessage.message;
        else if (cur.viewOnceMessage?.message) cur = cur.viewOnceMessage.message;
        else if (cur.viewOnceMessageV2?.message) cur = cur.viewOnceMessageV2.message;
        else if (cur.viewOnceMessageV2Extension?.message) cur = cur.viewOnceMessageV2Extension.message;
        else if (cur.documentWithCaptionMessage?.message) cur = cur.documentWithCaptionMessage.message;
        else if (cur.editedMessage?.message) cur = cur.editedMessage.message;
        else break;
    }
    return cur;
}

function extractText(root) {
    if (!root) return '';
    return (
        root.conversation ||
        root.extendedTextMessage?.text ||
        root.imageMessage?.caption ||
        root.videoMessage?.caption ||
        root.documentMessage?.caption ||
        ''
    );
}

function extractContextInfo(root) {
    return (
        root?.extendedTextMessage?.contextInfo ||
        root?.imageMessage?.contextInfo ||
        root?.videoMessage?.contextInfo ||
        root?.audioMessage?.contextInfo ||
        root?.stickerMessage?.contextInfo ||
        root?.documentMessage?.contextInfo ||
        {}
    );
}

async function getGroupMetaCached(sock, groupJid) {
    const now = Date.now();
    const cached = groupMetaCache.get(groupJid);
    if (cached && now - cached.ts < META_CACHE_TTL_MS) return cached.meta;
    try {
        const meta = await sock.groupMetadata(groupJid);
        if (meta) {
            groupMetaCache.set(groupJid, { meta, ts: now });
            if (groupMetaCache.size > 80) {
                groupMetaCache.delete(groupMetaCache.keys().next().value);
            }
            return meta;
        }
    } catch {}
    return cached?.meta || null;
}

async function resolveUserKey(sock, msg, ctx) {
    const candidates = [
        msg?.key?.participantPn,
        msg?.key?.senderPn,
        msg?.participantPn,
        msg?.senderPn,
        ctx?.sender,
        msg?.key?.participant,
        msg?.key?.participantAlt,
        msg?.key?.remoteJidAlt,
        msg?.key?.remoteJid
    ].filter(Boolean);

    for (const raw of candidates) {
        const s = String(raw);
        if (s.endsWith('@s.whatsapp.net')) {
            const d = cleanDigits(s);
            if (d) return d;
        }
    }

    const lidJid = candidates.find((j) => String(j).endsWith('@lid'));
    if (lidJid && typeof sock?.signalRepository?.lidMapping?.getPNForLID === 'function') {
        try {
            const pn = await sock.signalRepository.lidMapping.getPNForLID(lidJid);
            const d = cleanDigits(pn);
            if (d) return d;
        } catch {}
    }

    const from = ctx?.from || msg?.key?.remoteJid || '';
    if (lidJid && from.endsWith('@g.us')) {
        const meta = await getGroupMetaCached(sock, from);
        const lidDigits = cleanDigits(lidJid);
        const found = (meta?.participants || []).find((p) => {
            const ids = [p.id, p.lid, p.phoneNumber, p.jid].filter(Boolean).map(cleanDigits);
            return ids.includes(lidDigits);
        });
        const pnDigits = cleanDigits(found?.phoneNumber || found?.jid || '');
        if (pnDigits) return pnDigits;
    }

    return cleanDigits(ctx?.senderNumber || candidates[0] || 'unknown') || 'unknown';
}

function getUserHistory(userKey) {
    const entry = store.histories[userKey];
    if (!entry || !Array.isArray(entry.messages)) return [];
    return entry.messages.slice(-store.maxMessages);
}

function appendUserTurn(userKey, userText, assistantText) {
    const now = Date.now();
    const prev = getUserHistory(userKey);
    const updated = [
        ...prev,
        { role: 'user', text: String(userText).slice(0, MAX_STORED_CHARS), ts: now },
        { role: 'assistant', text: String(assistantText).slice(0, MAX_STORED_CHARS), ts: now }
    ].slice(-store.maxMessages);

    store.histories[userKey] = { updatedAt: now, messages: updated };

    const keys = Object.keys(store.histories);
    if (keys.length > MAX_USERS) {
        keys.sort((a, b) => (store.histories[a]?.updatedAt || 0) - (store.histories[b]?.updatedAt || 0));
        while (Object.keys(store.histories).length > MAX_USERS && keys.length) {
            delete store.histories[keys.shift()];
        }
    }

    saveStore();
}

// ==========================================
// 🔎 SMART API & JSON ANALYZER (Compacts large JSON + Live API Probe)
// ==========================================
function compactJsonSample(val, depth = 0) {
    if (depth > 3) return '...';
    if (val === null || val === undefined) return val;
    if (typeof val === 'string') {
        return val.length > 90 ? `${val.slice(0, 87)}...` : val;
    }
    if (typeof val === 'number' || typeof val === 'boolean') return val;
    if (Array.isArray(val)) {
        if (!val.length) return [];
        const sample = val.slice(0, 2).map((item) => compactJsonSample(item, depth + 1));
        if (val.length > 2) sample.push(`...(${val.length} items)`);
        return sample;
    }
    if (typeof val === 'object') {
        const out = {};
        const entries = Object.entries(val).slice(0, 12);
        for (const [k, v] of entries) {
            out[k] = compactJsonSample(v, depth + 1);
        }
        if (Object.keys(val).length > 12) out['...'] = `${Object.keys(val).length - 12} more keys`;
        return out;
    }
    return String(val);
}

function extractUrls(text) {
    const matches = String(text || '').match(/https?:\/\/[^\s"'<>`)\]]+/gi) || [];
    return [...new Set(matches.map((u) => u.replace(/[.,;!?]+$/, '')))];
}

function extractInlineJsonBlocks(text) {
    const s = String(text || '');
    const blocks = [];
    let start = -1;
    let depth = 0;
    let inStr = false;
    let esc = false;

    for (let i = 0; i < s.length; i++) {
        const ch = s[i];
        if (inStr) {
            if (esc) esc = false;
            else if (ch === '\\') esc = true;
            else if (ch === '"') inStr = false;
            continue;
        }
        if (ch === '"') {
            inStr = true;
            continue;
        }
        if (ch === '{' || ch === '[') {
            if (depth === 0) start = i;
            depth++;
        } else if (ch === '}' || ch === ']') {
            depth--;
            if (depth === 0 && start !== -1) {
                const candidate = s.slice(start, i + 1);
                if (candidate.length >= 10) {
                    try {
                        const parsed = JSON.parse(candidate);
                        if (parsed && typeof parsed === 'object') {
                            blocks.push({ raw: candidate, compact: compactJsonSample(parsed) });
                        }
                    } catch {}
                }
                start = -1;
            }
        }
    }
    return blocks;
}

async function probeApiUrlSafe(url) {
    try {
        const res = await axios.get(url, {
            timeout: PROBE_TIMEOUT_MS,
            maxContentLength: 2 * 1024 * 1024,
            headers: { 'User-Agent': 'Mozilla/5.0', 'Accept': 'application/json, */*' }
        });
        const ct = String(res.headers['content-type'] || '').toLowerCase();
        if (ct.includes('application/json') || (res.data && typeof res.data === 'object')) {
            const compact = JSON.stringify(compactJsonSample(res.data));
            return { kind: 'json', preview: compact.slice(0, 700) };
        }
        if (ct.startsWith('image/') || ct.startsWith('video/') || ct.startsWith('audio/')) {
            return { kind: 'binary', contentType: ct };
        }
        return { kind: 'text', contentType: ct, preview: String(res.data || '').slice(0, 200) };
    } catch {
        return null;
    }
}

async function enrichPromptWithApiAndJson(userPrompt, quotedText = '', forceProbe = false) {
    const combined = `${userPrompt}\n${quotedText}`;
    const urls = extractUrls(combined);
    const jsonBlocks = extractInlineJsonBlocks(combined);

    let cleanUserPrompt = userPrompt;
    if (jsonBlocks.length) {
        for (const jb of jsonBlocks) {
            if (jb.raw.length > 450 && cleanUserPrompt.includes(jb.raw)) {
                cleanUserPrompt = cleanUserPrompt.replace(jb.raw, JSON.stringify(jb.compact));
            }
        }
    }

    const extraNotes = [];
    if (urls.length) {
        extraNotes.push(`Detected API URL(s): ${urls.slice(0, 4).join(', ')}`);
    }

    // Live-probe up to 2 API URLs if user didn't already paste JSON (or if forceProbe is true)
    if (urls.length && (!jsonBlocks.length || forceProbe)) {
        for (const u of urls.slice(0, 2)) {
            const probed = await probeApiUrlSafe(u);
            if (!probed) continue;
            if (probed.kind === 'json') {
                extraNotes.push(`Live JSON from ${u}: ${probed.preview}`);
            } else if (probed.kind === 'binary') {
                extraNotes.push(`Live Response from ${u}: direct binary media (${probed.contentType}) — use responseType: "arraybuffer" or { url }.`);
            }
        }
    }

    let finalPrompt = quotedText
        ? `Quoted context:\n"""\n${quotedText.slice(0, 900)}\n"""\n\nTask:\n${cleanUserPrompt}`
        : cleanUserPrompt;

    if (extraNotes.length) {
        finalPrompt += `\n\n[API/JSON ANALYSIS]\n${extraNotes.join('\n')}`;
    }

    return finalPrompt;
}

// ==========================================
// 🧹 AUTO-FIX CASING & SYNTAX VALIDATOR
// ==========================================
function fixPluginCasing(text) {
    return String(text || '')
        .replace(/lib\/Nora(?=\.js|['"`/\s]|$)/g, 'lib/nora')
        .replace(/((?:const|let|var)\s*\{[^}]*)\bnora\b([^}]*\}\s*=\s*require\s*\([^)]*lib\/nora(?:\.js)?[^)]*\))/gi, '$1Nora$2')
        .replace(/\bnora\s*\(\s*\{/g, 'Nora({')
        .replace(/\bfromme\s*:/g, 'fromMe:')
        .replace(/\bm\.sendernumber\b/g, 'm.senderNumber')
        .replace(/\bm\.isgroup\b/g, 'm.isGroup')
        .replace(/\bm\.isowner\b/g, 'm.isOwner')
        .replace(/\bm\.isdirectowner\b/g, 'm.isDirectOwner')
        .replace(/\bm\.issudo\b/g, 'm.isSudo');
}

function stripCodeFences(text) {
    const s = String(text || '').trim();
    const m = s.match(/```(?:js|javascript|cjs)?\s*\r?\n([\s\S]*?)\r?\n?```/i);
    return (m ? m[1] : s).trim();
}

function checkGeneratedSyntax(replyText) {
    const match = String(replyText || '').match(/```(?:js|javascript|cjs)?\s*\r?\n([\s\S]*?)\r?\n?```/i);
    if (!match) return '';
    let code = match[1].trim();
    if (!code) return '';
    if (code.startsWith('>')) code = code.slice(1).trim();
    try {
        new vm.Script(code, { filename: 'generated_plugin.js' });
        return '';
    } catch (err) {
        return `\n\n⚠️ _Syntax warning:_ \`${err.message}\``;
    }
}

function inspectPluginSnippet(rawInput) {
    let code = stripCodeFences(rawInput);
    if (code.startsWith('>')) code = code.slice(1).trim();
    const issues = [];

    if (!code) return { ok: false, issues: ['No code provided.'] };

    try {
        new vm.Script(code, { filename: 'check_plugin.js' });
    } catch (err) {
        issues.push(`Syntax Error: \`${err.message}\``);
    }

    if (/lib\/Nora/g.test(code)) issues.push('Use lowercase `lib/nora` (Linux is case-sensitive).');
    if (/\bnora\s*\(\s*\{/.test(code)) issues.push('Use capital `Nora({ ... })`, not `nora({ ... })`.');
    if (/\bfromme\s*:/.test(code)) issues.push('Use `fromMe:` (capital M), not `fromme:`.');
    if (/\bNora\s*\(/.test(code) && !/\brequire\s*\([^)]*lib\/nora/i.test(code)) {
        issues.push('Add `const { Nora, mode } = require("../lib/nora");` at the top.');
    }
    if (!/\bNora\s*\(/.test(code) && !/module\.exports\s*=/.test(code)) {
        issues.push('No `Nora({...})` or `module.exports = ...` command found.');
    }
    return { ok: issues.length === 0, issues };
}

// ==========================================
// 🔌 GET API BUILDER (Dual Server + Multi-Model Fallback)
// ==========================================
function buildSpecPrompt(specText, history, currentPrompt, encodedBudget) {
    const latestBlock = `User: ${currentPrompt}\nAssistant:`;
    const baseText = `${specText}\n\n${latestBlock}`;
    if (encodedBudget <= 0) return baseText;

    let curLen = encodeURIComponent(baseText).length;
    const selected = [];

    for (let i = history.length - 1; i >= 0; i--) {
        const h = history[i];
        const label = h.role === 'assistant' ? 'Assistant' : 'User';
        const snippet = String(h.text || '').trim().slice(0, MAX_HISTORY_ITEM_CHARS);
        if (!snippet) continue;
        const line = `${label}: ${snippet}\n`;
        const encLen = encodeURIComponent(line).length;
        if (curLen + encLen > encodedBudget) break;
        selected.unshift(line);
        curLen += encLen;
    }

    if (!selected.length) return baseText;
    return `${specText}\n\nPrevious plugin turns:\n${selected.join('')}\n${latestBlock}`;
}

function extractApiResult(data) {
    if (data && typeof data === 'object' && data.status === false) {
        throw new Error(data.message || data.error || 'API returned status=false');
    }
    const raw = typeof data === 'string'
        ? data
        : (data?.result ?? data?.reply ?? data?.response ?? data?.answer ?? data?.output ?? '');
    const cleaned = String(raw || '')
        .replace(/<badge\b[^>]*>[\s\S]*?<\/badge>/gi, '')
        .replace(/<badge\b[^>]*\/?>/gi, '')
        .replace(/\n{3,}/g, '\n\n')
        .trim()
        .replace(/^(?:assistant|bot|ai)\s*:\s*/i, '')
        .trim();
    if (!cleaned) throw new Error('Empty response from API.');
    return fixPluginCasing(cleaned);
}

async function requestSingleEndpoint(baseUrl, apiName, modelVer, promptText, timeoutMs = API_TIMEOUT_MS) {
    const encoded = encodeURIComponent(promptText);
    const model = modelVer || DEFAULT_GPT4_MODEL;
    const url = apiName === 'gemini'
        ? `${baseUrl}/api/gemini?q=${encoded}`
        : `${baseUrl}/api/gpt4?prompt=${encoded}&model=${encodeURIComponent(model)}`;

    const res = await axios.get(url, {
        timeout: timeoutMs,
        headers: {
            'User-Agent': 'Mozilla/5.0',
            'Accept': 'application/json'
        }
    });

    return extractApiResult(res.data);
}

async function callWithFallback(history, currentPrompt) {
    const primary = store.primaryApi === 'gemini' ? 'gemini' : 'gpt4';
    const secondary = primary === 'gemini' ? 'gpt4' : 'gemini';
    const selectedModel = store.model || DEFAULT_GPT4_MODEL;
    const altModels = ['4.3', '8.8', '2.3', '12', '33', '98']
        .filter((m) => m !== selectedModel)
        .slice(0, 2);

    const targets = [
        {
            api: primary,
            model: selectedModel,
            timeout: API_TIMEOUT_MS,
            tiers: [
                { name: 'full', spec: NORA_FULL_SPEC, budget: MAX_ENCODED_FULL },
                { name: 'compact', spec: NORA_COMPACT_SPEC, budget: MAX_ENCODED_COMPACT },
                { name: 'tiny', spec: NORA_TINY_SPEC, budget: 0 }
            ]
        },
        {
            api: secondary,
            model: selectedModel,
            timeout: FALLBACK_TIMEOUT_MS,
            tiers: [
                { name: 'compact', spec: NORA_COMPACT_SPEC, budget: MAX_ENCODED_COMPACT },
                { name: 'tiny', spec: NORA_TINY_SPEC, budget: 0 }
            ]
        },
        ...altModels.map((m) => ({
            api: 'gpt4',
            model: m,
            timeout: FALLBACK_TIMEOUT_MS,
            tiers: [{ name: 'tiny', spec: NORA_TINY_SPEC, budget: 0 }]
        }))
    ];

    let lastErr = null;
    let clockHits = 0;
    const tried = [];

    for (const baseUrl of API_BASES) {
        const hostTag = baseUrl.includes('nora-api') ? 'nora' : 'kira';

        for (const target of targets) {
            const label = `${hostTag}/${target.api === 'gemini' ? 'gemini' : `gpt4:${target.model}`}`;
            tried.push(label);

            for (const t of target.tiers) {
                const payload = buildSpecPrompt(t.spec, history, currentPrompt, t.budget);
                try {
                    const text = await requestSingleEndpoint(baseUrl, target.api, target.model, payload, target.timeout);
                    if (isBogusClockReply(text, currentPrompt)) {
                        clockHits++;
                        console.log(`[PLUGINAI] Ignored UTC clock reply from ${label} (${t.name})`);
                        lastErr = new Error(`Backend ${label} returned UTC clock instead of AI text`);
                        continue;
                    }
                    return { text, source: label, tier: t.name };
                } catch (err) {
                    lastErr = err;
                    const status = err?.response?.status;
                    console.log(`[PLUGINAI] ${label} (${t.name}) failed: ${status || err.message}`);
                    if (status === 400 || status === 413 || status === 414 || status === 431) {
                        continue;
                    }
                    break;
                }
            }
        }
    }

    if (clockHits > 0) {
        const uniq = [...new Set(tried)].join(', ');
        throw new Error(`API returned "Current time (UTC)" instead of a plugin across: ${uniq}. Run \`.pluginai test\` to check which model is working.`);
    }

    throw lastErr || new Error('All AI endpoints failed.');
}

async function runModelsDiagnostic(targetArg = '') {
    const mode = String(targetArg || '').toLowerCase().trim();
    const baseUrl = API_BASES[0];

    if (mode === 'full') {
        const specCases = [
            { label: 'gemini (tiny)', api: 'gemini', model: store.model, prompt: `${NORA_TINY_SPEC}\n\nUser: Create a ping plugin` },
            { label: 'gemini (full)', api: 'gemini', model: store.model, prompt: `${NORA_FULL_SPEC}\n\nUser: Create a ping plugin` },
            { label: `gpt4:${store.model} (tiny)`, api: 'gpt4', model: store.model, prompt: `${NORA_TINY_SPEC}\n\nUser: Create a ping plugin` },
            { label: `gpt4:${store.model} (full)`, api: 'gpt4', model: store.model, prompt: `${NORA_FULL_SPEC}\n\nUser: Create a ping plugin` }
        ];
        const lines = [];
        for (const c of specCases) {
            try {
                const ans = await requestSingleEndpoint(baseUrl, c.api, c.model, c.prompt, TEST_TIMEOUT_MS);
                const tag = isBogusClockReply(ans) ? '🕒 CLOCK' : '✅ OK';
                lines.push(`• \`${c.label}\`: ${tag} — ${ans.replace(/\s+/g, ' ').slice(0, 60)}`);
            } catch (e) {
                lines.push(`• \`${c.label}\`: ❌ ${e?.response?.status || e.message}`);
            }
        }
        return lines.join('\n');
    }

    const targets = mode === 'gemini'
        ? [{ label: 'gemini', api: 'gemini', model: store.model }]
        : (GPT4_MODELS.includes(mode)
            ? [{ label: `gpt4:${mode}`, api: 'gpt4', model: mode }]
            : [
                { label: 'gemini', api: 'gemini', model: store.model },
                ...GPT4_MODELS.map((m) => ({ label: `gpt4:${m}`, api: 'gpt4', model: m }))
            ]);

    const probePrompt = 'Reply with only the word OK';
    const lines = [];

    for (let i = 0; i < targets.length; i += 2) {
        const batch = targets.slice(i, i + 2);
        const results = await Promise.allSettled(
            batch.map((t) => requestSingleEndpoint(baseUrl, t.api, t.model, probePrompt, TEST_TIMEOUT_MS))
        );
        for (let j = 0; j < batch.length; j++) {
            const t = batch[j];
            const r = results[j];
            if (r.status === 'fulfilled') {
                const clean = r.value.replace(/\s+/g, ' ').slice(0, 45);
                const tag = isBogusClockReply(r.value) ? '🕒 CLOCK' : '✅ OK';
                lines.push(`• \`${t.label}\`: ${tag} — ${clean}`);
            } else {
                const err = r.reason;
                lines.push(`• \`${t.label}\`: ❌ ${err?.response?.status || err?.message || 'Error'}`);
            }
        }
    }

    return lines.join('\n');
}

function splitForWhatsApp(text, maxLen = MAX_REPLY_CHUNK) {
    const clean = String(text || '').trim();
    if (clean.length <= maxLen) return [clean];

    const chunks = [];
    let rest = clean;
    while (rest.length > maxLen && chunks.length < 3) {
        let cut = rest.lastIndexOf('\n\n', maxLen);
        if (cut < maxLen * 0.4) cut = rest.lastIndexOf('\n', maxLen);
        if (cut < maxLen * 0.4) cut = rest.lastIndexOf(' ', maxLen);
        if (cut < 1) cut = maxLen;
        chunks.push(rest.slice(0, cut).trim());
        rest = rest.slice(cut).trim();
    }
    if (rest) chunks.push(rest.slice(0, maxLen));
    return chunks.filter(Boolean);
}

function formatApiError(err) {
    const status = err?.response?.status;
    if (status === 429) return 'AI API rate limit reached. Wait a few seconds and try again.';
    if (status === 502 || status === 503 || status === 504) return 'AI server is waking up or busy. Try again in a moment.';
    if (status === 414) return 'Prompt/history was too long. Run `.pluginai clear` and try again.';
    if (err?.code === 'ECONNABORTED' || /timeout/i.test(err?.message || '')) {
        return 'AI server took too long to wake up (timeout). Retry once.';
    }
    return err?.message || 'Unexpected AI error.';
}

async function runPluginTurn(sock, msg, ctx, userPrompt, quotedText = '', forceProbe = false) {
    const from = ctx.from;
    const userKey = await resolveUserKey(sock, msg, ctx);

    if (activeUsers.has(userKey)) {
        return ctx.reply('⏳ *Please wait for your previous plugin reply to finish!*');
    }

    activeUsers.add(userKey);

    try {
        sock.sendPresenceUpdate('composing', from).catch(() => {});
        const fullPrompt = await enrichPromptWithApiAndJson(userPrompt, quotedText, forceProbe);
        const history = getUserHistory(userKey);
        const { text: rawAnswer, source, tier } = await callWithFallback(history, fullPrompt);
        console.log(`[PLUGINAI] OK via ${source} (${tier})`);

        const syntaxNote = checkGeneratedSyntax(rawAnswer);
        const finalAnswer = `${rawAnswer}${syntaxNote}`;

        appendUserTurn(userKey, userPrompt, rawAnswer);

        const chunks = splitForWhatsApp(finalAnswer);
        const footer = ctx.footerText || '';

        for (let i = 0; i < chunks.length; i++) {
            if (i > 0) await sleep(350);
            const isLast = i === chunks.length - 1;
            const sent = await sock.sendMessage(
                from,
                { text: isLast ? `${chunks[i]}${footer}` : chunks[i] },
                { quoted: msg }
            );
            trackBotMsgId(sent);
        }
        return true;
    } catch (err) {
        await ctx.reply(`❌ *PluginAI Error:* ${formatApiError(err)}`);
        return true;
    } finally {
        sock.sendPresenceUpdate('paused', from).catch(() => {});
        activeUsers.delete(userKey);
    }
}

function formatModelsCard(p) {
    const lines = GPT4_MODELS.map((m) =>
        `• \`${m}\`${store.primaryApi === 'gpt4' && store.model === m ? ' ✅ *(active)*' : ''}`
    ).join('\n');
    return (
        `╭━━〔 *🧠 ᴘʟᴜɢɪɴ ᴀɪ ᴍᴏᴅᴇʟꜱ* 〕━━╮\n` +
        `┃ *ᴘʀɪᴍᴀʀʏ:* ${store.primaryApi.toUpperCase()}` +
        (store.primaryApi === 'gpt4' ? ` (v${store.model})` : '') + `\n` +
        `╰━━━━━━━━━━━━━━━━━━━━━━╯\n\n` +
        `*◈ ɢᴘᴛ4 ᴠᴇʀꜱɪᴏɴꜱ:*\n${lines}\n\n` +
        `*◈ ɢᴇᴍɪɴɪ:*\n• \`gemini\`${store.primaryApi === 'gemini' ? ' ✅ *(active)*' : ''}\n\n` +
        `_Switch: \`${p}pluginai model 8.8\` or \`${p}pluginai api gemini\`_\n` +
        `_Live probe: \`${p}pluginai test\` or \`${p}pluginai test full\`_`
    );
}

function formatStatusCard(p, userCount) {
    const apiLabel = store.primaryApi === 'gemini'
        ? `Gemini (Fallback: GPT4 v${store.model})`
        : `GPT4 v${store.model} (Fallback: Gemini)`;
    return (
        `╭━━〔 *🧩 ɴᴏʀᴀ x ᴍᴅ ᴘʟᴜɢɪɴ ᴀɪ* 〕━━╮\n` +
        `┃ *ꜱᴛᴀᴛᴜꜱ:* ${store.enabled ? 'ON ✅' : 'OFF ❌'}\n` +
        `┃ *ᴀᴄᴄᴇꜱꜱ:* ${ALLOW_SUDO ? 'OWNER + SUDO 🔒' : 'OWNER ONLY 🔒'}\n` +
        `┃ *ᴀᴘɪ:* ${apiLabel}\n` +
        `┃ *ʏᴏᴜʀ ʜɪꜱᴛᴏʀʏ:* ${userCount}/${store.maxMessages} msgs\n` +
        `╰━━━━━━━━━━━━━━━━━━━━━━╯\n\n` +
        `*◈ ᴜꜱᴀɢᴇ:*\n` +
        `• \`${p}pluginai <idea>\` — Generate a NORA X MD plugin\n` +
        `• \`${p}pluginai <api_url> [json]\` — Auto-build plugin from API/JSON\n` +
        `• \`${p}pluginai fromapi <url> [cmd]\` — Live probe API & build plugin\n` +
        `• Swipe-reply to edit / add aliases / fix bugs\n` +
        `• \`${p}pluginai models\` | \`test\` | \`check\` | \`help\`\n\n` +
        `_Install generated code in chat with leading \`>\`._`
    );
}

module.exports = {
    command: 'pluginai',
    category: 'owner',

    // Handles prefix-less `pluginai <idea>` and swipe-replies to pluginai outputs (Owner Only)
    async before(sock, msg, ctx) {
        if (!msg?.message || msg?.key?.fromMe) return false;
        if (!store.enabled) return false;
        if (!isAllowed(ctx)) return false;

        const root = unwrapMsg(msg.message);
        const text = extractText(root).trim();
        if (!text || text.trimStart().startsWith('>')) return false;

        const ctxInfo = extractContextInfo(root);
        const quotedRoot = unwrapMsg(ctxInfo?.quotedMessage);
        const quotedText = extractText(quotedRoot).trim();
        const stanzaId = ctxInfo?.stanzaId ? String(ctxInfo.stanzaId) : '';

        const triggerMatch = text.match(/^pluginai(?:[\s,:;-]+([\s\S]+))?$/i);
        if (triggerMatch) {
            const prompt = (triggerMatch[1] || '').trim();
            if (!prompt && !quotedText) return false;
            return await runPluginTurn(sock, msg, ctx, prompt || 'Improve or explain this plugin code.', quotedText);
        }

        if (stanzaId && botMsgIds.has(stanzaId)) {
            return await runPluginTurn(sock, msg, ctx, text, quotedText);
        }

        return false;
    },

    async execute(sock, msg, args, ctx) {
        if (!isAllowed(ctx)) {
            return ctx.reply('⚠️ *Only Bot Owner can use PluginAI!*');
        }

        const { reply, prefix } = ctx;
        const p = prefix || '.';
        const root = unwrapMsg(msg.message);
        const ctxInfo = extractContextInfo(root);
        const quotedRoot = unwrapMsg(ctxInfo?.quotedMessage);
        const quotedText = extractText(quotedRoot).trim();

        const first = (args[0] || '').toLowerCase();
        const second = (args[1] || '').toLowerCase();

        if (!args.length && !quotedText) {
            const userKey = await resolveUserKey(sock, msg, ctx);
            return reply(formatStatusCard(p, getUserHistory(userKey).length));
        }

        if (first === 'help' && args.length === 1) {
            return reply(
                `╭━━〔 *🧩 ᴘʟᴜɢɪɴ ᴀɪ ʜᴇʟᴘ (ᴏᴡɴᴇʀ)* 〕━━╮\n` +
                `• \`${p}pluginai <idea>\` — Create a Nora plugin\n` +
                `• \`${p}pluginai <api_url> + json\` — Build from API & JSON\n` +
                `• \`${p}pluginai fromapi <url> [cmd]\` — Live probe API & generate\n` +
                `• \`pluginai <idea>\` — Same without prefix\n` +
                `• Swipe-reply — Edit / refine last plugin\n` +
                `• \`${p}pluginai models\` — All 7 GPT4 models + Gemini\n` +
                `• \`${p}pluginai model <ver>\` — Set GPT4 version\n` +
                `• \`${p}pluginai api gpt4 | gemini\` — Switch primary API\n` +
                `• \`${p}pluginai test\` — Live check all models\n` +
                `• \`${p}pluginai test full\` — Check tiny vs full spec\n` +
                `• \`${p}pluginai check\` — Check syntax & casing\n` +
                `• \`${p}pluginai spec\` — View \`Nora({...})\` cheat-sheet\n` +
                `• \`${p}pluginai history\` / \`clear\` / \`clearall\`\n` +
                `• \`${p}pluginai on\` / \`off\`\n` +
                `• \`${p}pluginai limit 20\` (${MIN_HISTORY_MESSAGES}-${MAX_HISTORY_MESSAGES})\n` +
                `╰━━━━━━━━━━━━━━━━━━━━━━╯\n\n` +
                `_For normal chat, use \`${p}chatbot on\`._`
            );
        }

        if (first === 'fromapi' || first === 'buildapi') {
            const rest = args.slice(1).join(' ').trim();
            if (!rest && !quotedText) {
                return reply(
                    `⚠️ *Provide an API URL (and optional command name or JSON)!*\n` +
                    `_Ex: \`${p}pluginai fromapi https://nora-api-3u2w.onrender.com/api/tod?type=truth truth\`_`
                );
            }
            const prompt = `Build a complete, production-ready NORA X MD plugin using this API endpoint and its exact JSON response structure: ${rest}`;
            return await runPluginTurn(sock, msg, ctx, prompt, quotedText, true);
        }

        if (first === 'models' || (first === 'model' && args.length === 1)) {
            return reply(formatModelsCard(p));
        }

        if (first === 'test') {
            await sock.sendMessage(ctx.from, { react: { text: '⏳', key: msg.key } });
            const report = await runModelsDiagnostic(second);
            await sock.sendMessage(ctx.from, { react: { text: '✅', key: msg.key } });
            return reply(
                `╭━━〔 *🧪 ᴀᴘɪ ʟɪᴠᴇ ᴛᴇꜱᴛ* 〕━━╮\n\n` +
                `${report}\n\n` +
                `╰━━━━━━━━━━━━━━━━━━━━━━╯`
            );
        }

        if (first === 'spec' && args.length === 1) {
            return reply(
                `╭━━〔 *📘 ɴᴏʀᴀ ᴘʟᴜɢɪɴ ꜱᴘᴇᴄ* 〕━━╮\n` +
                `• Import: \`const { Nora, mode } = require("../lib/nora");\`\n` +
                `• Live install: paste with \`>\` prefix\n` +
                `• Run command: \`.cmdname\`\n` +
                `• Gist install: \`${p}plugin <gist-url>\`\n` +
                `• Delete custom: \`${p}delplugin <name>\`\n` +
                `• DB sync: \`lib/dbSync.js\` (\`getSection\`, \`saveSection\`, \`onSync\`)\n` +
                `• \`m\` props: \`reply\`, \`react\`, \`reply_message\`, \`args\`, \`match\`, \`from\`, \`senderNumber\`, \`isGroup\`, \`isOwner\`, \`sock\`\n` +
                `• \`sent\` props: \`sent.edit(text)\`, \`sent.delete()\`\n` +
                `• Hooks (module.exports): \`execute\`, \`before\`, \`watch\`\n` +
                `╰━━━━━━━━━━━━━━━━━━━━━━╯`
            );
        }

        if (first === 'check') {
            const codeInput = args.slice(1).join(' ').trim() || quotedText;
            const res = inspectPluginSnippet(codeInput);
            if (res.ok) {
                return reply('✅ *Syntax & NORA Casing Check Passed!*\n_Ready to paste with leading `>`._');
            }
            return reply(`⚠️ *Issues Found:*\n${res.issues.map((x) => `• ${x}`).join('\n')}`);
        }

        if (first === 'history' && args.length === 1) {
            const userKey = await resolveUserKey(sock, msg, ctx);
            const hist = getUserHistory(userKey);
            if (!hist.length) return reply('ℹ️ *No saved PluginAI history for you yet.*');
            const lines = hist.map((h, i) => {
                const who = h.role === 'user' ? 'You' : 'AI';
                const snippet = h.text.replace(/\s+/g, ' ').slice(0, 50);
                return `*${i + 1}.* [${who}] ${snippet}${h.text.length > 50 ? '...' : ''}`;
            }).join('\n');
            return reply(
                `╭━━〔 *🧠 ᴘʟᴜɢɪɴᴀɪ ʜɪꜱᴛᴏʀʏ (${hist.length}/${store.maxMessages})* 〕━━╮\n\n` +
                `${lines}\n\n` +
                `_Clear yours: \`${p}pluginai clear\`_`
            );
        }

        if ((first === 'clear' || first === 'reset') && args.length === 1) {
            const userKey = await resolveUserKey(sock, msg, ctx);
            if (!store.histories[userKey]) return reply('ℹ️ *Your PluginAI history is already empty.*');
            delete store.histories[userKey];
            saveStore();
            return reply('🗑️ *Your PluginAI history has been cleared!*');
        }

        if ((first === 'on' || first === 'off') && args.length === 1) {
            store.enabled = first === 'on';
            saveStore();
            return reply(`✅ *ᴘʟᴜɢɪɴ ᴀɪ:* *${store.enabled ? 'ON ✅' : 'OFF ❌'}*`);
        }

        if (first === 'api' && args.length === 2 && (second === 'gpt4' || second === 'gemini')) {
            store.primaryApi = second;
            saveStore();
            const fallbackLabel = second === 'gpt4' ? 'GEMINI' : `GPT4 v${store.model}`;
            return reply(`✅ *Primary API:* *${second.toUpperCase()}* (Fallback: *${fallbackLabel}*)`);
        }

        if (first === 'model' && args.length === 2) {
            if (second === 'default' || second === 'reset') {
                store.model = DEFAULT_GPT4_MODEL;
                store.primaryApi = 'gpt4';
                saveStore();
                return reply(`✅ *GPT4 Model reset to:* \`${store.model}\``);
            }
            const chosen = args[1].trim();
            if (!GPT4_MODELS.includes(chosen)) {
                return reply(`⚠️ *Invalid GPT4 version!*\nAvailable: ${GPT4_MODELS.map((m) => `\`${m}\``).join(', ')}`);
            }
            store.model = chosen;
            store.primaryApi = 'gpt4';
            saveStore();
            return reply(`✅ *Primary set to GPT4 v${store.model}*`);
        }

        if (first === 'limit' && args.length === 2 && !Number.isNaN(parseInt(args[1], 10))) {
            const n = parseInt(args[1], 10);
            if (n < MIN_HISTORY_MESSAGES || n > MAX_HISTORY_MESSAGES) {
                return reply(`⚠️ *Choose between ${MIN_HISTORY_MESSAGES} and ${MAX_HISTORY_MESSAGES}!*`);
            }
            store.maxMessages = n;
            for (const entry of Object.values(store.histories)) {
                if (Array.isArray(entry.messages) && entry.messages.length > n) {
                    entry.messages = entry.messages.slice(-n);
                }
            }
            saveStore();
            return reply(`✅ *History limit:* *${n} messages/user*`);
        }

        if (first === 'clearall' && args.length === 1) {
            const total = Object.keys(store.histories).length;
            store.histories = {};
            saveStore();
            return reply(`🧹 *Cleared PluginAI history for ${total} user${total === 1 ? '' : 's'}!*`);
        }

        if (!store.enabled) return;

        const prompt = args.join(' ').trim() || 'Improve or explain this plugin code.';
        await runPluginTurn(sock, msg, ctx, prompt, quotedText);
    }
};
