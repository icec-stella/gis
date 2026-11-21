/**
 * Precomputed drive-time snapshot (src/data/drive-time-snapshot.json).
 *
 *  1. Offline: the snapshot is current for the data, and snapshot-served metrics are internally
 *     consistent (per-state table sums to the US row, gap splits add up, every drive time works).
 *  2. Network (skip with SKIP_OSRM_METRICS_TESTS=1): snapshot results equal a live OSRM run for a
 *     few small states at several drive times.
 *
 * Run: npm test
 */

const assert = require('node:assert/strict');
const { describe, it } = require('node:test');
const request = require('supertest');

const {
    app,
    loadDataset,
    getDriveTimeSnapshot,
    computeMetricsForStateAbbrev,
    liveOsrmReachability,
    snapshotReachability
} = require('../server.js');

const SKIP_NETWORK = /^1|true|yes$/i.test(String(process.env.SKIP_OSRM_METRICS_TESTS || ''));
const COUNT_FIELDS = [
    'walmartsOutsideRange',
    'viableGapWalmarts',
    'systemicGapWalmarts',
    'totalWalmarts',
    'cityCentersWithinRange',
    'linacsWithinRange'
];

function data() {
    return {
        walmarts: loadDataset('walmart-locations.json'),
        linacs: loadDataset('linac-locations.json'),
        hospitals: loadDataset('hospital-locations.json')
    };
}

describe('drive-time snapshot (offline)', () => {
    it('matches the current data', () => {
        const { walmarts, linacs, hospitals } = data();
        const { snapshot, reason } = getDriveTimeSnapshot(walmarts, linacs, hospitals);
        assert.ok(snapshot, `snapshot not usable: ${reason} — run node scripts/build-drive-time-snapshot.js`);
    });

    it('/api/metrics-source reports the snapshot', async () => {
        const res = await request(app).get('/api/metrics-source');
        assert.equal(res.status, 200);
        assert.equal(res.body.source, 'snapshot');
    });

    for (const minutes of [15, 60, 180]) {
        it(`${minutes} min: per-state table sums to the US row; gap splits add up`, async () => {
            const us = await request(app).get('/api/metrics').query({ state: 'US', driveTimeMinutes: minutes });
            assert.equal(us.status, 200);
            assert.equal(us.body.source, 'snapshot');

            const all = await request(app).get('/api/metrics/states').query({ driveTimeMinutes: minutes });
            assert.equal(all.status, 200);
            const states = Object.values(all.body.states);
            for (const k of COUNT_FIELDS) {
                const sum = states.reduce((acc, m) => acc + m[k], 0);
                assert.equal(sum, us.body[k], `${k}: state sum vs US`);
            }
            for (const [code, m] of Object.entries(all.body.states)) {
                assert.equal(m.viableGapWalmarts + m.systemicGapWalmarts, m.walmartsOutsideRange, `${code} split`);
            }
            assert.equal(us.body.systemicGapWalmartPins.length, us.body.systemicGapWalmarts);
            assert.equal(us.body.linacGapWalmartPins.length, us.body.walmartsOutsideRange);
        });
    }

    it('gap counts never shrink as the drive time gets shorter', async () => {
        let prev = -1;
        for (const minutes of [180, 120, 90, 60, 45, 30, 15]) {
            const res = await request(app).get('/api/metrics').query({ state: 'US', driveTimeMinutes: minutes });
            assert.ok(res.body.walmartsOutsideRange >= prev, `${minutes} min`);
            prev = res.body.walmartsOutsideRange;
        }
    });

    it('/api/metrics/states refuses drive times below the snapshot minimum', async () => {
        const res = await request(app).get('/api/metrics/states').query({ driveTimeMinutes: 10 });
        assert.equal(res.status, 409);
    });
});

describe('drive-time snapshot vs live OSRM', { skip: SKIP_NETWORK, concurrency: false, timeout: 900000 }, () => {
    for (const state of ['DE', 'RI', 'WY', 'HI']) {
        it(`${state}: snapshot equals live at 30 / 60 / 120 min`, { timeout: 300000 }, async () => {
            const { walmarts, linacs, hospitals } = data();
            const { snapshot } = getDriveTimeSnapshot(walmarts, linacs, hospitals);
            assert.ok(snapshot, 'snapshot not usable');
            for (const minutes of [30, 60, 120]) {
                const args = [state, walmarts, linacs, hospitals, minutes * 60, 50];
                const live = await computeMetricsForStateAbbrev(...args, liveOsrmReachability);
                const snap = await computeMetricsForStateAbbrev(...args, snapshotReachability(snapshot));
                for (const k of COUNT_FIELDS) {
                    assert.equal(snap[k], live[k], `${state} ${minutes} min ${k}`);
                }
                assert.deepEqual(snap.systemicGapWalmartPins, live.systemicGapWalmartPins);
            }
        });
    }
});
