/**
 * Builds src/data/drive-time-snapshot.json — the precomputed drive times the web app serves
 * instead of running OSRM on every Run Analysis / table view.
 *
 *   node scripts/build-drive-time-snapshot.js
 *
 * Re-run this whenever walmart / LINAC / hospital data or the destination rules in server.js
 * change. Until then the server detects the stale snapshot (fingerprint mismatch) and falls back
 * to live OSRM, so outdated numbers are never served.
 *
 * For every Walmart with valid coordinates it records, using the same OSRM Table calls and the
 * same per-state destination sets as /api/metrics:
 *   l — minimum drive time (seconds) to any LINAC destination, or null if none is routable;
 *   h — minimum drive time (seconds) to any eligible hospital, or null if none is routable.
 *       Only recorded for stores that could be a LINAC gap at the slider minimum
 *       (l is null or l > MIN_DRIVE_MINUTES); other stores never need the hospital backstop.
 *
 * A store is "within X minutes" of a destination set exactly when its minimum is ≤ X, so these
 * minima reproduce live results for every slider value ≥ MIN_DRIVE_MINUTES (and any hospital
 * backstop ceiling).
 *
 * The run sends the full Walmart × LINAC matrix plus the hospital matrix to the public OSRM
 * server and takes roughly 30–60 minutes. Progress is checkpointed per state in
 * scripts/cache/, so an interrupted run resumes where it left off.
 */

const fs = require('fs');
const path = require('path');

const {
    getDriveTimes,
    loadDataset,
    linacRowsForDriveTimeOsrm,
    hospitalRowsForDriveTimeOsrm,
    walmartRowHasValidCoords,
    analysisStateCodes,
    snapshotStoreKey,
    computeDriveTimeFingerprint,
    DRIVE_TIME_SNAPSHOT_FILE
} = require('../server.js');

/** Matches the slider minimum in public/index.html (min="15"). */
const MIN_DRIVE_MINUTES = 15;
const STATE_CONCURRENCY = 4;
const MAX_ATTEMPTS = 4;

const OUT_FILE = path.join(__dirname, '..', DRIVE_TIME_SNAPSHOT_FILE);
const CHECKPOINT_FILE = path.join(__dirname, 'cache', 'drive-time-snapshot.partial.json');

function minDuration(row) {
    let best = null;
    if (Array.isArray(row)) {
        for (const s of row) {
            if (s != null && (best == null || s < best)) best = s;
        }
    }
    return best;
}

async function withRetry(label, fn) {
    for (let attempt = 1; ; attempt++) {
        try {
            return await fn();
        } catch (err) {
            if (attempt >= MAX_ATTEMPTS) throw err;
            const waitMs = 5000 * attempt;
            console.warn(`  ${label}: ${err.message || err} — retry ${attempt}/${MAX_ATTEMPTS - 1} in ${waitMs / 1000}s`);
            await new Promise((r) => setTimeout(r, waitMs));
        }
    }
}

/** Per-state minima keyed by snapshotStoreKey. Identical keys share one OSRM row. */
async function buildState(code, walmarts, linacs, hospitals) {
    const byKey = new Map();
    for (const w of walmarts) {
        if (w.state === code && walmartRowHasValidCoords(w)) {
            const key = snapshotStoreKey(w);
            if (!byKey.has(key)) byKey.set(key, w);
        }
    }
    const keys = [...byKey.keys()];
    const stores = keys.map((k) => byKey.get(k));
    const out = {};
    if (stores.length === 0) return out;

    const linacDest = linacRowsForDriveTimeOsrm(code, linacs);
    const linacMatrix = linacDest.length
        ? await withRetry(`${code} LINAC`, () => getDriveTimes(stores, linacDest))
        : [];
    keys.forEach((k, i) => {
        out[k] = { l: linacDest.length ? minDuration(linacMatrix[i]) : null };
    });

    const minSeconds = MIN_DRIVE_MINUTES * 60;
    const gapIdx = keys
        .map((k, i) => i)
        .filter((i) => out[keys[i]].l == null || out[keys[i]].l > minSeconds);
    const hospDest = hospitalRowsForDriveTimeOsrm(code, hospitals);
    if (gapIdx.length) {
        const gapStores = gapIdx.map((i) => stores[i]);
        const hospMatrix = hospDest.length
            ? await withRetry(`${code} hospitals`, () => getDriveTimes(gapStores, hospDest))
            : [];
        gapIdx.forEach((i, gi) => {
            out[keys[i]].h = hospDest.length ? minDuration(hospMatrix[gi]) : null;
        });
    }
    console.log(
        `  ${code}: ${stores.length} store locations × ${linacDest.length} LINACs; ${gapIdx.length} × ${hospDest.length} hospitals`
    );
    return out;
}

async function main() {
    const walmarts = loadDataset('walmart-locations.json');
    const linacs = loadDataset('linac-locations.json');
    const hospitals = loadDataset('hospital-locations.json');
    const fingerprint = computeDriveTimeFingerprint(walmarts, linacs, hospitals);
    const codes = analysisStateCodes(walmarts, linacs);

    let checkpoint = { fingerprint, minDriveMinutes: MIN_DRIVE_MINUTES, states: {} };
    if (fs.existsSync(CHECKPOINT_FILE)) {
        const prev = JSON.parse(fs.readFileSync(CHECKPOINT_FILE, 'utf8'));
        if (prev.fingerprint === fingerprint && prev.minDriveMinutes === MIN_DRIVE_MINUTES) {
            checkpoint = prev;
            console.log(`Resuming: ${Object.keys(prev.states).length}/${codes.length} states already done.`);
        }
    }
    fs.mkdirSync(path.dirname(CHECKPOINT_FILE), { recursive: true });

    const todo = codes.filter((c) => !checkpoint.states[c]);
    console.log(`Building drive-time snapshot: ${todo.length} states to compute (${STATE_CONCURRENCY} in parallel).`);
    const started = Date.now();

    for (let i = 0; i < todo.length; i += STATE_CONCURRENCY) {
        const chunk = todo.slice(i, i + STATE_CONCURRENCY);
        const results = await Promise.all(chunk.map((c) => buildState(c, walmarts, linacs, hospitals)));
        chunk.forEach((c, j) => {
            checkpoint.states[c] = results[j];
        });
        fs.writeFileSync(CHECKPOINT_FILE, JSON.stringify(checkpoint));
        const done = Object.keys(checkpoint.states).length;
        console.log(`[${done}/${codes.length}] ${((Date.now() - started) / 60000).toFixed(1)} min elapsed`);
    }

    const stores = {};
    for (const code of codes) Object.assign(stores, checkpoint.states[code]);

    const snapshot = {
        version: 1,
        generatedAt: new Date().toISOString(),
        osrm: 'http://router.project-osrm.org/table/v1/driving',
        minDriveMinutes: MIN_DRIVE_MINUTES,
        fingerprint,
        note: 'Generated by scripts/build-drive-time-snapshot.js. l = min seconds to any LINAC destination, h = min seconds to any eligible hospital (only for stores that can be a LINAC gap at >= minDriveMinutes). Do not edit by hand.',
        stores
    };
    fs.writeFileSync(OUT_FILE, JSON.stringify(snapshot));
    fs.rmSync(CHECKPOINT_FILE, { force: true });
    console.log(`Wrote ${OUT_FILE} (${Object.keys(stores).length} store locations) in ${((Date.now() - started) / 60000).toFixed(1)} min.`);
}

main().catch((err) => {
    console.error('Snapshot build failed:', err);
    console.error(`Progress so far is kept in ${CHECKPOINT_FILE}; re-run to resume.`);
    process.exit(1);
});
