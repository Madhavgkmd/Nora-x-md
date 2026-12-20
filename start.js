const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ENTRY = path.join(__dirname, 'index.js');
const NPM_DIR = path.join(__dirname, '.npm');
const LEGACY_TMP_DIR = path.join(__dirname, '.tmp');
const TEMP_DIR = path.join(__dirname, 'temp');

// ANSI colors (Neon purple theme)
const C = {
    reset: '\x1b[0m',
    bold: '\x1b[1m',
    dim: '\x1b[2m',
    white: '\x1b[97m',
    green: '\x1b[92m',
    yellow: '\x1b[93m',
    gray: '\x1b[90m',
    p1: '\x1b[38;5;93m',
    p2: '\x1b[38;5;129m',
    p3: '\x1b[38;5;135m',
    p4: '\x1b[38;5;141m',
    p5: '\x1b[38;5;177m'
};

const BANNER = [
    `${C.p1}${C.bold}  █   █  ███  ████   ███    █   █   █   █ ████ ${C.reset}`,
    `${C.p2}${C.bold}  ██  █ █   █ █   █ █   █    █ █    ██ ██ █   █${C.reset}`,
    `${C.p3}${C.bold}  █ █ █ █   █ ████  █████     █     █ █ █ █   █${C.reset}`,
    `${C.p4}${C.bold}  █  ██ █   █ █  █  █   █    █ █    █   █ █   █${C.reset}`,
    `${C.p5}${C.bold}  █   █  ███  █   █ █   █   █   █   █   █ ████ ${C.reset}`,
    `${C.gray}  ─────────────────────────────────────────────${C.reset}`
];

function printBanner() {
    process.stdout.write(`\n${BANNER.join('\n')}\n\n`);
}

function ensureTempDir() {
    try {
        fs.mkdirSync(TEMP_DIR, { recursive: true });
    } catch {}
}

// Silent storage cleanup (only keeps a single `temp` folder)
function cleanStorage(clearAllTemp = false) {
    for (const dir of [NPM_DIR, LEGACY_TMP_DIR]) {
        try {
            if (fs.existsSync(dir)) {
                fs.rmSync(dir, { recursive: true, force: true });
            }
        } catch {}
    }

    const now = Date.now();
    const maxAgeMs = 10 * 60 * 1000;

    try {
        if (fs.existsSync(TEMP_DIR)) {
            for (const name of fs.readdirSync(TEMP_DIR)) {
                const full = path.join(TEMP_DIR, name);
                try {
                    if (clearAllTemp) {
                        fs.rmSync(full, { recursive: true, force: true });
                    } else {
                        const stat = fs.statSync(full);
                        if (now - stat.mtimeMs > maxAgeMs) {
                            fs.rmSync(full, { recursive: true, force: true });
                        }
                    }
                } catch {}
            }
        }
    } catch {}

    ensureTempDir();
}

const cleanupTimer = setInterval(() => cleanStorage(false), 10 * 60 * 1000);
if (typeof cleanupTimer.unref === 'function') cleanupTimer.unref();

const childEnv = {
    ...process.env,
    TMPDIR: TEMP_DIR,
    TEMP: TEMP_DIR,
    TMP: TEMP_DIR
};

const stripAnsi = (str) => str.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '');

function processLine(rawLine, state, isErr) {
    const plain = stripAnsi(rawLine).trim();
    const plainNoSymbols = plain.replace(/^[^\p{L}\p{N}]+/u, '');

    if (!plain) {
        if (state.connectedShown) {
            (isErr ? process.stderr : process.stdout).write('\n');
        }
        return;
    }

    // 1. Suppress noisy internal startup messages
    if (
        /^=+$/.test(plain) ||
        /npm\s+warn\s+allow-scripts/i.test(plain) ||
        /http\s+server\s+listening\s+on\s+port\s+\d+/i.test(plain) ||
        /restored\s+nora_database\.json/i.test(plain) ||
        /^welcome\s+to\s+nora\s*x\s*md\b/i.test(plainNoSymbols)
    ) {
        return;
    }

    // 2. Environment injected (show once)
    if (/injected\s+env\s*\(\d+\)/i.test(plain)) {
        if (!state.envShown) {
            state.envShown = true;
            process.stdout.write(`  ${C.green}✔${C.reset} ${C.white}Injected env${C.reset}\n`);
        }
        return;
    }

    // 3. Unique plugins count
    const pluginMatch = plain.match(/loaded\s+(\d+)\s+unique\s+plugins/i);
    if (pluginMatch) {
        if (!state.pluginsShown) {
            state.pluginsShown = true;
            process.stdout.write(`  ${C.green}✔${C.reset} ${C.white}Loaded ${pluginMatch[1]} unique plugins${C.reset}\n`);
        }
        return;
    }

    // 4. Session accepted (ignore errors/failures so real errors stay visible)
    if (
        /session\b.*\b(accepted|restored|loaded|verified|valid)\b/i.test(plain) &&
        !/(fail|error|invalid|expired|missing|not\s+found|deleted)/i.test(plain)
    ) {
        if (!state.sessionShown) {
            state.sessionShown = true;
            process.stdout.write(`  ${C.green}✔${C.reset} ${C.white}Session ID accepted${C.reset}\n`);
        }
        return;
    }

    // 5. Final connected banner
    if (/you\s+successfully\s+connected/i.test(plain)) {
        if (!state.sessionShown) {
            state.sessionShown = true;
            process.stdout.write(`  ${C.green}✔${C.reset} ${C.white}Session ID accepted${C.reset}\n`);
        }
        if (!state.connectedShown) {
            state.connectedShown = true;
            process.stdout.write(
                `\n  ${C.bold}${C.white}Welcome to Nora X MD${C.reset}\n` +
                `  ${C.green}●${C.reset} ${C.bold}${C.p4}Nora X MD Connected${C.reset}\n\n`
            );
        }
        return;
    }

    // Reset connected flag if socket drops so reconnect prints cleanly again
    if (/\b(reconnecting|connection\s+closed|connection\s+lost)\b/i.test(plain)) {
        state.connectedShown = false;
    }

    // Pass through runtime logs, commands, and errors unchanged
    (isErr ? process.stderr : process.stdout).write(`${rawLine}\n`);
}

function attachPipe(stream, state, isErr) {
    let buffer = '';
    stream.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop();
        for (const line of lines) {
            processLine(line, state, isErr);
        }
    });
    stream.on('end', () => {
        if (buffer.length > 0) {
            processLine(buffer, state, isErr);
            buffer = '';
        }
    });
}

let activeChild = null;
let shuttingDown = false;

function handleShutdown(sig) {
    shuttingDown = true;
    clearInterval(cleanupTimer);
    if (activeChild && !activeChild.killed) {
        activeChild.kill(sig);
    }
}

process.on('SIGINT', () => handleShutdown('SIGINT'));
process.on('SIGTERM', () => handleShutdown('SIGTERM'));

function startBot() {
    if (shuttingDown) return;

    cleanStorage(true);
    printBanner();

    const state = {
        envShown: false,
        pluginsShown: false,
        sessionShown: false,
        connectedShown: false
    };

    const child = spawn(
        process.execPath,
        ['--max-old-space-size=160', ENTRY],
        {
            stdio: ['inherit', 'pipe', 'pipe'],
            env: childEnv
        }
    );

    activeChild = child;
    attachPipe(child.stdout, state, false);
    attachPipe(child.stderr, state, true);

    child.on('exit', (code, signal) => {
        activeChild = null;

        if (shuttingDown) {
            process.stdout.write(`  ${C.gray}● Nora X MD stopped.${C.reset}\n`);
            return;
        }

        // Exit code 42 = clean restart requested by .update nora / .restart
        if (code === 42) {
            process.stdout.write(`\n  ${C.p4}↻ Restarting Nora X MD...${C.reset}\n`);
            return setTimeout(startBot, 1000);
        }

        // Unexpected crash -> auto-restart after 3s
        if (code !== 0) {
            process.stdout.write(`\n  ${C.yellow}▲ Process exited (${code || signal}). Restarting in 3s...${C.reset}\n`);
            return setTimeout(startBot, 3000);
        }

        clearInterval(cleanupTimer);
        process.stdout.write(`  ${C.gray}● Nora X MD stopped.${C.reset}\n`);
    });
}

startBot();
