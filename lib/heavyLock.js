// File: lib/heavyLock.js
// Smart Silent Queue: Light/Medium jobs run in parallel; 200 MB+ files or 240 MB+ RAM wait silently 1-by-1

const HEAVY_FILE_BYTES = 200 * 1024 * 1024; // 200 MB+ = heavy (change to 250 or 300 if needed)
const HIGH_RAM_MB = 240;                    // 240 MB+ RSS = queue to prevent OOM crash
const LOCK_SAFETY_MS = 10 * 60 * 1000;      // 10 min safety auto-release for large files

let locked = false;
const waitQueue = [];

function getRssMB() {
    return process.memoryUsage().rss / (1024 * 1024);
}

function shouldQueue({ sizeBytes = 0, heavy = false, thresholdBytes = HEAVY_FILE_BYTES } = {}) {
    if (heavy) return true;
    if (Number(sizeBytes) >= thresholdBytes) return true;
    if (getRssMB() >= HIGH_RAM_MB) return true;
    return false;
}

/**
 * Below 200 MB & RAM < 240 MB -> returns immediately (runs in parallel).
 * 200 MB+ or RAM >= 240 MB -> silently waits until active heavy job finishes.
 */
function acquireHeavyLock(opts = {}) {
    if (!shouldQueue(opts)) {
        return Promise.resolve(() => {});
    }

    return new Promise((resolve) => {
        const grant = () => {
            locked = true;
            let released = false;

            const release = () => {
                if (released) return;
                released = true;
                clearTimeout(safetyTimer);
                locked = false;

                const next = waitQueue.shift();
                if (next) next();
            };

            const safetyTimer = setTimeout(release, LOCK_SAFETY_MS);
            if (typeof safetyTimer.unref === 'function') safetyTimer.unref();

            resolve(release);
        };

        if (!locked) {
            grant();
        } else {
            waitQueue.push(grant);
        }
    });
}

async function withSmartQueue(opts, fn) {
    const release = await acquireHeavyLock(opts);
    try {
        return await fn();
    } finally {
        release();
    }
}

module.exports = {
    acquireHeavyLock,
    withSmartQueue,
    shouldQueue,
    getRssMB
};
