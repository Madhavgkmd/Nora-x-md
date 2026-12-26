const config = require('../config');

// `mode` passed to `fromMe: mode` follows Nora X MD's live public/private setting
const mode = 'auto';

const toSmallCaps = (text) => {
    const map = {'a':'ᴀ','b':'ʙ','c':'ᴄ','d':'ᴅ','e':'ᴇ','f':'ꜰ','g':'ɢ','h':'ʜ','i':'ɪ','j':'ᴊ','k':'ᴋ','l':'ʟ','m':'ᴍ','n':'ɴ','o':'ᴏ','p':'ᴘ','q':'ǫ','r':'ʀ','s':'ꜱ','t':'ᴛ','u':'ᴜ','v':'ᴠ','w':'ᴡ','x':'x','y':'ʏ','z':'ᴢ','A':'ᴀ','B':'ʙ','C':'ᴄ','D':'ᴅ','E':'ᴇ','F':'ꜰ','G':'ɢ','H':'ʜ','I':'ɪ','J':'ᴊ','K':'ᴋ','L':'ʟ','M':'ᴍ','N':'ɴ','O':'ᴏ','P':'ᴘ','Q':'ǫ','R':'ʀ','S':'ꜱ','T':'ᴛ','U':'ᴜ','V':'ᴠ','W':'ᴡ','X':'x','Y':'ʏ','Z':'ᴢ'};
    return String(text || '').split('').map((c) => map[c] || c).join('');
};

function unwrapQuoted(m) {
    let cur = m;
    for (let i = 0; i < 6 && cur; i++) {
        if (cur.ephemeralMessage?.message) cur = cur.ephemeralMessage.message;
        else if (cur.viewOnceMessage?.message) cur = cur.viewOnceMessage.message;
        else if (cur.viewOnceMessageV2?.message) cur = cur.viewOnceMessageV2.message;
        else if (cur.documentWithCaptionMessage?.message) cur = cur.documentWithCaptionMessage.message;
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

function buildReplyMessage(rawMsg) {
    const root = unwrapQuoted(rawMsg);
    const ctx =
        root?.extendedTextMessage?.contextInfo ||
        root?.imageMessage?.contextInfo ||
        root?.videoMessage?.contextInfo ||
        root?.audioMessage?.contextInfo ||
        root?.stickerMessage?.contextInfo ||
        root?.documentMessage?.contextInfo ||
        {};
    const qRaw = ctx.quotedMessage;
    if (!qRaw) return null;

    const q = unwrapQuoted(qRaw);
    const text = extractText(q);
    return {
        msg: q,
        text,
        sender: ctx.participant || '',
        stanzaId: ctx.stanzaId || '',
        isImage: Boolean(q?.imageMessage),
        isVideo: Boolean(q?.videoMessage || q?.ptvMessage),
        isAudio: Boolean(q?.audioMessage),
        isSticker: Boolean(q?.stickerMessage),
        isDocument: Boolean(q?.documentMessage)
    };
}

let captureList = null;

function beginCapture() {
    captureList = [];
}

function endCapture() {
    const out = captureList || [];
    captureList = null;
    return out;
}

function Nora(info = {}, handler) {
    if (typeof handler !== 'function') {
        throw new Error('Nora plugin requires an async handler function.');
    }

    const pattern = String(info.pattern || info.command || info.name || '').toLowerCase().trim();
    if (!pattern) {
        throw new Error('Nora plugin requires a "pattern" (command name).');
    }

    const rawAliases = info.alias || info.aliases || [];
    const aliases = (Array.isArray(rawAliases) ? rawAliases : String(rawAliases).split(','))
        .map((a) => String(a).toLowerCase().trim())
        .filter((a) => a && a !== pattern);

    const category = String(info.type || info.category || 'custom').toLowerCase().trim();
    const desc = String(info.desc || info.description || '').trim();
    const fromMe = info.fromMe;

    const cmdObj = {
        command: pattern,
        aliases,
        category,
        desc,
        isNoraCustom: true,
        async execute(sock, msg, args, ctx) {
            // `fromMe: true` -> owner/sudo only; `fromMe: mode` -> follows live public/private mode
            if (fromMe === true && !ctx.isOwner) return;

            const match = args.join(' ').trim();
            const activeSettings = ctx.activeSettings || (config.getSettings ? config.getSettings() : (config.settings || {}));
            const rawBotName = activeSettings.botName || 'Nora x md';
            const footerText = ctx.footerText || `\n\n_ᴘᴏᴡᴇʀᴇᴅ ʙʏ ${toSmallCaps(rawBotName)}_`;

            const replyFn = async (text, opts = {}) => {
                const body = opts.noFooter ? String(text) : String(text) + footerText;
                const payload = { text: body };
                if (opts.mentions) payload.mentions = opts.mentions;
                const sent = await sock.sendMessage(ctx.from, payload, { quoted: msg });

                if (sent && typeof sent === 'object') {
                    sent.edit = async (newText, editOpts = {}) => {
                        const editedBody = editOpts.noFooter ? String(newText) : String(newText) + footerText;
                        return sock.sendMessage(ctx.from, { text: editedBody, edit: sent.key });
                    };
                    sent.delete = async () => sock.sendMessage(ctx.from, { delete: sent.key });
                }
                return sent;
            };

            const m = {
                sock,
                msg,
                from: ctx.from,
                sender: ctx.sender,
                senderNumber: ctx.senderNumber,
                isGroup: Boolean(ctx.from && ctx.from.endsWith('@g.us')),
                isOwner: Boolean(ctx.isOwner),
                isDirectOwner: Boolean(ctx.isDirectOwner),
                isSudo: Boolean(ctx.isSudo),
                prefix: ctx.prefix || '.',
                args,
                match,
                text: match,
                commands: ctx.commands,
                config: ctx.config || config,
                reply_message: buildReplyMessage(msg.message),
                reply: replyFn,
                react: async (emoji) => sock.sendMessage(ctx.from, { react: { text: emoji, key: msg.key } })
            };

            return handler(m, match);
        }
    };

    if (global.noraCommands && typeof global.noraCommands.set === 'function') {
        global.noraCommands.set(pattern, cmdObj);
        for (const a of aliases) {
            global.noraCommands.set(a, cmdObj);
        }
    }

    if (Array.isArray(captureList)) {
        captureList.push({ pattern, aliases, category, desc });
    }

    return cmdObj;
}

module.exports = { Nora, mode, beginCapture, endCapture };
