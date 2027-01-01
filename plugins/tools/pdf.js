// File: plugins/tools/pdf.js
// Multi-user Unlimited Image-to-PDF Builder (Zero npm deps, Disk-streamed, RAM-safe)
// Commands: .pdf (save image), .pdfget [name] (build & send), .pdfclear (reset queue)

const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { pipeline } = require('stream/promises');
const { downloadContentFromMessage } = require('@whiskeysockets/baileys');
const { acquireHeavyLock } = require('../../lib/heavyLock');

const PDF_ROOT = path.join(os.tmpdir(), 'nora_pdf_sessions');
const SESSION_TTL_MS = 30 * 60 * 1000; // Auto-clean abandoned queues after 30 mins
const DEFAULT_PDF_NAME = 'Nora x md';

// In-memory session index (stores only file paths, NOT image buffers -> ~0 MB RAM)
const sessions = new Map();

function ensureDirSync(dir) {
    try {
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    } catch {}
}

ensureDirSync(PDF_ROOT);

// Periodic cleanup of abandoned sessions so panel disk never fills up
setInterval(async () => {
    const now = Date.now();
    for (const [key, sess] of sessions.entries()) {
        if (!sess.building && now - sess.updatedAt > SESSION_TTL_MS) {
            sessions.delete(key);
            await fsp.rm(sess.dir, { recursive: true, force: true }).catch(() => {});
        }
    }
}, 5 * 60 * 1000).unref();

function unwrapMsg(m) {
    if (!m) return null;
    if (m.deviceSentMessage) return unwrapMsg(m.deviceSentMessage.message);
    if (m.ephemeralMessage) return unwrapMsg(m.ephemeralMessage.message);
    if (m.viewOnceMessage) return unwrapMsg(m.viewOnceMessage.message);
    if (m.viewOnceMessageV2) return unwrapMsg(m.viewOnceMessageV2.message);
    if (m.viewOnceMessageV2Extension) return unwrapMsg(m.viewOnceMessageV2Extension.message);
    return m;
}

function getCtx(msg, ctx = {}) {
    const from = ctx.from || msg.key.remoteJid;
    return {
        from,
        prefix: ctx.prefix || '.',
        footerText: ctx.footerText || '',
        reply: ctx.reply || ((text) => Promise.resolve(text))
    };
}

function getSessionKey(sock, msg, from) {
    const rawSender = msg.key.fromMe
        ? (sock.user?.id || 'owner')
        : (msg.key.participant || msg.key.remoteJid || 'user');
    const cleanSender = String(rawSender).split(':')[0].split('@')[0];
    const cleanChat = String(from || '').split('@')[0];
    return `${cleanChat}_${cleanSender}`;
}

function getOrCreateSession(key) {
    let sess = sessions.get(key);
    if (!sess) {
        const hash = crypto.createHash('md5').update(key).digest('hex').slice(0, 12);
        const dir = path.join(PDF_ROOT, `s_${hash}_${Date.now()}`);
        ensureDirSync(dir);
        sess = { dir, files: [], totalBytes: 0, updatedAt: Date.now(), building: false };
        sessions.set(key, sess);
    } else {
        ensureDirSync(sess.dir);
        sess.updatedAt = Date.now();
    }
    return sess;
}

function extractImageSource(msg) {
    const root = unwrapMsg(msg?.message);
    if (!root) return null;

    const quoted = unwrapMsg(root.extendedTextMessage?.contextInfo?.quotedMessage);
    const sources = [root, quoted].filter(Boolean);

    for (const src of sources) {
        if (src.imageMessage) {
            return { media: src.imageMessage, type: 'image' };
        }
        if (src.documentMessage) {
            const mime = String(src.documentMessage.mimetype || '').toLowerCase();
            if (mime.startsWith('image/')) {
                return { media: src.documentMessage, type: 'document' };
            }
        }
    }
    return null;
}

function sanitizePdfName(rawName) {
    let name = String(rawName || '').trim();
    if (!name) name = DEFAULT_PDF_NAME;
    name = name.replace(/[\\/:*?"<>|]/g, '_').replace(/\.pdf$/i, '').trim();
    if (!name) name = DEFAULT_PDF_NAME;
    return `${name.slice(0, 80)}.pdf`;
}

function isJpegBuffer(buf) {
    return buf && buf.length > 4 && buf[0] === 0xFF && buf[1] === 0xD8;
}

function convertToJpeg(inFile, outFile) {
    return new Promise((resolve, reject) => {
        execFile(
            'ffmpeg',
            ['-y', '-threads', '1', '-i', inFile, '-frames:v', '1', '-q:v', '3', outFile],
            { timeout: 30000, maxBuffer: 1024 * 1024 },
            (err) => (err ? reject(err) : resolve())
        );
    });
}

// Parse JPEG width, height & color space directly from SOF markers (pure JS)
function parseJpegInfo(buf) {
    let offset = 2; // Skip SOI (FF D8)
    while (offset + 1 < buf.length) {
        if (buf[offset] !== 0xFF) {
            offset++;
            continue;
        }
        while (offset < buf.length && buf[offset] === 0xFF) offset++;
        if (offset >= buf.length) break;

        const marker = buf[offset++];
        if (marker === 0xD9 || marker === 0xDA) break; // EOI or SOS
        if (marker === 0x01 || (marker >= 0xD0 && marker <= 0xD7)) continue;

        if (offset + 1 >= buf.length) break;
        const len = buf.readUInt16BE(offset);
        if (len < 2 || offset + len > buf.length) break;

        const isSOF =
            (marker >= 0xC0 && marker <= 0xC3) ||
            (marker >= 0xC5 && marker <= 0xC7) ||
            (marker >= 0xC9 && marker <= 0xCB) ||
            (marker >= 0xCD && marker <= 0xCF);

        if (isSOF && len >= 8) {
            const height = buf.readUInt16BE(offset + 3);
            const width = buf.readUInt16BE(offset + 5);
            const components = buf[offset + 7];
            const colorSpace =
                components === 1 ? '/DeviceGray' :
                components === 4 ? '/DeviceCMYK' : '/DeviceRGB';
            return { width: width || 595, height: height || 842, colorSpace };
        }
        offset += len;
    }
    return { width: 595, height: 842, colorSpace: '/DeviceRGB' };
}

// Stream-writes a valid PDF 1.4 directly to disk (1 image in memory at a time)
async function buildPdfFromJpegs(jpgFiles, outPdfPath) {
    const fh = await fsp.open(outPdfPath, 'w');
    let byteOffset = 0;

    const writeStr = async (str) => {
        const b = Buffer.from(str, 'latin1');
        await fh.write(b, 0, b.length);
        byteOffset += b.length;
    };

    const writeBuf = async (buf) => {
        await fh.write(buf, 0, buf.length);
        byteOffset += buf.length;
    };

    try {
        const count = jpgFiles.length;
        const totalObjs = 2 + count * 3;
        const offsets = new Array(totalObjs + 1).fill(0);

        await writeStr('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n');

        // Obj 1: Catalog
        offsets[1] = byteOffset;
        await writeStr('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');

        // Obj 2: Pages
        const kids = [];
        for (let i = 0; i < count; i++) {
            kids.push(`${3 + i * 3} 0 R`);
        }
        offsets[2] = byteOffset;
        await writeStr(`2 0 obj\n<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${count} >>\nendobj\n`);

        // Pages + Contents + Images
        for (let i = 0; i < count; i++) {
            const pageId = 3 + i * 3;
            const contentId = 4 + i * 3;
            const imgId = 5 + i * 3;

            const jpgBuf = await fsp.readFile(jpgFiles[i]);
            const { width, height, colorSpace } = parseJpegInfo(jpgBuf);

            // Fit width to A4 width (595.28 pt) while keeping exact image aspect ratio
            const pageW = 595.28;
            const pageH = Number(Math.max(50, (height / width) * pageW).toFixed(2));

            offsets[pageId] = byteOffset;
            await writeStr(
                `${pageId} 0 obj\n` +
                `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageW} ${pageH}] ` +
                `/Resources << /XObject << /Im0 ${imgId} 0 R >> >> /Contents ${contentId} 0 R >>\n` +
                `endobj\n`
            );

            const contentStream = `q\n${pageW} 0 0 ${pageH} 0 0 cm\n/Im0 Do\nQ\n`;
            offsets[contentId] = byteOffset;
            await writeStr(
                `${contentId} 0 obj\n` +
                `<< /Length ${Buffer.byteLength(contentStream, 'latin1')} >>\n` +
                `stream\n${contentStream}endstream\n` +
                `endobj\n`
            );

            offsets[imgId] = byteOffset;
            await writeStr(
                `${imgId} 0 obj\n` +
                `<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} ` +
                `/ColorSpace ${colorSpace} /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpgBuf.length} >>\n` +
                `stream\n`
            );
            await writeBuf(jpgBuf);
            await writeStr('\nendstream\nendobj\n');
        }

        // Cross-reference table
        const xrefOffset = byteOffset;
        await writeStr(`xref\n0 ${totalObjs + 1}\n0000000000 65535 f \n`);
        for (let id = 1; id <= totalObjs; id++) {
            await writeStr(`${String(offsets[id]).padStart(10, '0')} 00000 n \n`);
        }

        await writeStr(
            `trailer\n<< /Size ${totalObjs + 1} /Root 1 0 R >>\n` +
            `startxref\n${xrefOffset}\n%%EOF\n`
        );
    } finally {
        await fh.close().catch(() => {});
    }
}

module.exports = [
    // ==========================================
    // 1. SAVE IMAGE TO USER'S PDF QUEUE (.pdf)
    // ==========================================
    {
        command: 'pdf',
        aliases: ['addpdf', 'pdfadd'],
        category: 'tools',

        async execute(sock, msg, _args, ctx) {
            const { from, prefix, reply } = getCtx(msg, ctx);
            const target = extractImageSource(msg);

            if (!target) {
                return reply(
                    `⚠️ Send or reply to an image with \`${prefix}pdf\`.\n` +
                    `_When done, type \`${prefix}pdfget\` or \`${prefix}pdfget FileName\`._`
                );
            }

            const key = getSessionKey(sock, msg, from);
            const sess = getOrCreateSession(key);

            if (sess.building) {
                return reply('⏳ Please wait, your previous PDF is being created.');
            }

            await sock.sendMessage(from, { react: { text: '⏳', key: msg.key } }).catch(() => {});

            const stamp = `${String(sess.files.length + 1).padStart(4, '0')}_${Date.now()}`;
            const rawFile = path.join(sess.dir, `raw_${stamp}.bin`);
            const jpgFile = path.join(sess.dir, `img_${stamp}.jpg`);

            try {
                const stream = await downloadContentFromMessage(target.media, target.type);
                await pipeline(stream, fs.createWriteStream(rawFile));

                const head = Buffer.alloc(4);
                const fd = await fsp.open(rawFile, 'r');
                await fd.read(head, 0, 4, 0);
                await fd.close();

                if (isJpegBuffer(head)) {
                    await fsp.rename(rawFile, jpgFile);
                } else {
                    await convertToJpeg(rawFile, jpgFile);
                    await fsp.unlink(rawFile).catch(() => {});
                }

                const stat = await fsp.stat(jpgFile);
                sess.files.push(jpgFile);
                sess.totalBytes += stat.size;
                sess.updatedAt = Date.now();

                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } }).catch(() => {});
            } catch (err) {
                console.error('[PDF ADD ERROR]:', err.message);
                await fsp.unlink(rawFile).catch(() => {});
                await fsp.unlink(jpgFile).catch(() => {});
                await sock.sendMessage(from, { react: { text: '❌', key: msg.key } }).catch(() => {});
                await reply('⚠️ Failed to save image. Please try again.');
            }
        }
    },

    // ==========================================
    // 2. BUILD & SEND PDF (.pdfget [name])
    // ==========================================
    {
        command: 'pdfget',
        aliases: ['getpdf', 'makepdf', 'topdf'],
        category: 'tools',

        async execute(sock, msg, args, ctx) {
            const { from, prefix, footerText, reply } = getCtx(msg, ctx);
            const key = getSessionKey(sock, msg, from);
            const sess = sessions.get(key);

            if (!sess || !sess.files.length) {
                return reply(`⚠️ No images saved yet. Send or reply to images with \`${prefix}pdf\` first.`);
            }

            if (sess.building) return;
            sess.building = true;

            await sock.sendMessage(from, { react: { text: '⏳', key: msg.key } }).catch(() => {});

            const fileName = sanitizePdfName(args.join(' '));
            const outPdf = path.join(sess.dir, `out_${Date.now()}.pdf`);
            let release = () => {};

            try {
                release = await acquireHeavyLock({ sizeBytes: sess.totalBytes });

                const validFiles = [];
                for (const f of sess.files) {
                    if (fs.existsSync(f)) validFiles.push(f);
                }
                if (!validFiles.length) throw new Error('no_valid_images');

                await buildPdfFromJpegs(validFiles, outPdf);

                await sock.sendMessage(
                    from,
                    {
                        document: { url: outPdf },
                        mimetype: 'application/pdf',
                        fileName,
                        caption: `📄 *${fileName}* (${validFiles.length} pages)${footerText}`
                    },
                    { quoted: msg }
                );

                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } }).catch(() => {});
            } catch (err) {
                console.error('[PDF BUILD ERROR]:', err.message);
                await sock.sendMessage(from, { react: { text: '❌', key: msg.key } }).catch(() => {});
                await reply('⚠️ Failed to create PDF. Please try again.');
            } finally {
                release();
                sessions.delete(key);
                await fsp.rm(sess.dir, { recursive: true, force: true }).catch(() => {});
            }
        }
    },

    // ==========================================
    // 3. CLEAR SAVED IMAGES (.pdfclear)
    // ==========================================
    {
        command: 'pdfclear',
        aliases: ['clearpdf', 'pdfreset', 'pdfdel'],
        category: 'tools',

        async execute(sock, msg, _args, ctx) {
            const { from, reply } = getCtx(msg, ctx);
            const key = getSessionKey(sock, msg, from);
            const sess = sessions.get(key);

            if (!sess) {
                return reply('ℹ️ No saved PDF images to clear.');
            }

            sessions.delete(key);
            await fsp.rm(sess.dir, { recursive: true, force: true }).catch(() => {});
            await sock.sendMessage(from, { react: { text: '🗑️', key: msg.key } }).catch(() => {});
        }
    }
];
