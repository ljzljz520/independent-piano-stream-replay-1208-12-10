// Dual-core soak: 400 shows, three lanes each, the whole process pinned to two
// cores by `taskset`.  The main thread and all three lane workers share that
// two-core set, which is exactly the constraint under test.
//
// Delivery model
// --------------
// Shows are delivered in bounded batches.  After each batch the driver waits
// until every lane worker has drained its queue ("synced") before posting the
// next batch, so at most a few shows' bytes are in flight at once.  Without
// this, blasting all 400 shows at the start builds a multi-second backlog and
// the measured number says nothing about per-take assembly latency.
//
// Metric
// ------
// For every released take the driver computes two latencies:
//
//   assembly = readyAt       - dataCompleteAt   (lane clock)
//              lane saw the take's last data frame -> take playable
//
//   e2e      = readyAt       - collectedAt      (shared wall clock)
//              transport posted the take's last byte -> take playable
//
// `assembly` is the per-lane "data complete -> playable" delay and is the one
// the 85 ms bar targets.  `e2e` additionally includes IPC queueing and is
// reported alongside it for honesty.  Both use a single worker's monotonic
// clock or the shared performance.timeOrigin, so neither compares timestamps
// from unrelated clocks.

import { Worker } from 'node:worker_threads';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  STREAMS,
  encodeData,
  encodeEnd,
  encodeStart,
  makeTake,
  mulberry32,
  shuffle,
} from '../src/synth.mjs';
import { notesHash } from '../src/protocol.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const WORKER = join(HERE, 'lane-worker.mjs');
const CORES = '0,1';
// One show in flight per lane.  A show is posted, then the driver waits for all
// lanes to drain it before posting the next.  This keeps every measured take's
// wait attributable to its own assembly, not to a backlog of later shows.
const BATCH_SHOWS = 1;

function pinProcess() {
  try {
    execFileSync('taskset', ['-pc', CORES, String(process.pid)], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function allowedCpus() {
  try {
    const out = execFileSync('taskset', ['-pc', String(process.pid)], { encoding: 'utf8' });
    const match = out.match(/:\s*(.+)$/m);
    return match ? match[1].trim() : null;
  } catch {
    return null;
  }
}

// Build one show: three takes per lane.  The first take is fully shuffled.  The
// later two deliver every data frame before any end fragment, so the lane
// genuinely has to wait for the token after data completes.
function buildShow(showId, rand, nextSeq) {
  const perLane = new Map();
  let takeId = showId * 0x10000;
  for (const { streamId } of STREAMS) {
    const takes = [];
    for (let i = 0; i < 3; i++) takes.push(makeTake(streamId, nextSeq(streamId), takeId++, rand));
    const laneEvents = [];
    const [t0, t1, t2] = takes;
    const mixed = [{ bytes: new Uint8Array(encodeStart(t0)), takeSeq: t0.takeSeq }];
    for (let i = 0; i < t0.totalFrames; i++) {
      mixed.push({ bytes: new Uint8Array(encodeData(t0, i)), takeSeq: t0.takeSeq });
    }
    for (let i = 0; i < 3; i++) {
      mixed.push({ bytes: new Uint8Array(encodeEnd(t0, i)), takeSeq: t0.takeSeq });
    }
    shuffle(mixed, rand);
    laneEvents.push(...mixed);
    for (const take of [t1, t2]) {
      laneEvents.push({ bytes: new Uint8Array(encodeStart(take)), takeSeq: take.takeSeq });
      for (let i = 0; i < take.totalFrames; i++) {
        laneEvents.push({ bytes: new Uint8Array(encodeData(take, i)), takeSeq: take.takeSeq });
      }
      for (let i = 0; i < 3; i++) {
        laneEvents.push({ bytes: new Uint8Array(encodeEnd(take, i)), takeSeq: take.takeSeq });
      }
    }
    perLane.set(streamId, { events: laneEvents, truth: takes });
  }
  return perLane;
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

function round(x) {
  return Math.round(x * 1000) / 1000;
}

function stats(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mean = sorted.reduce((s, x) => s + x, 0) / Math.max(1, sorted.length);
  return {
    samples: sorted.length,
    p50: round(percentile(sorted, 50)),
    p95: round(percentile(sorted, 95)),
    p99: round(percentile(sorted, 99)),
    max: round(sorted.length === 0 ? 0 : sorted[sorted.length - 1]),
    mean: round(mean),
  };
}

const shows = Number.parseInt(process.argv[2] ?? '400', 10);
if (!Number.isInteger(shows) || shows <= 0) throw new Error('shows must be positive');

const pinned = pinProcess();
const cpuSet = allowedCpus();

const workers = new Map();
for (const { streamId } of STREAMS) {
  workers.set(streamId, new Worker(WORKER, { workerData: { streamId } }));
}

// Resolve when every lane worker has processed everything posted so far.
let syncId = 0;
function syncAll() {
  const id = ++syncId;
  return Promise.all(
    [...workers.values()].map(
      (worker) =>
        new Promise((resolve) => {
          const onMessage = (msg) => {
            if (msg.type === 'synced' && msg.id === id) {
              worker.off('message', onMessage);
              resolve();
            }
          };
          worker.on('message', onMessage);
          worker.postMessage({ type: 'sync', id });
        }),
    ),
  );
}

const rand = mulberry32(0xa11ce);
const truth = new Map();
const laneSeq = new Map(STREAMS.map((s) => [s.streamId, 0]));
function nextSeq(streamId) {
  const seq = laneSeq.get(streamId);
  laneSeq.set(streamId, seq + 1);
  return seq;
}

const t0 = performance.now();
for (let batchStart = 0; batchStart < shows; batchStart += BATCH_SHOWS) {
  const batchEnd = Math.min(shows, batchStart + BATCH_SHOWS);
  for (let showId = batchStart; showId < batchEnd; showId++) {
    const show = buildShow(showId, rand, nextSeq);
    for (const [streamId, lane] of show) {
      truth.set(`${showId}:${streamId}`, new Map(lane.truth.map((t) => [t.takeId, t])));
      const worker = workers.get(streamId);
      for (const event of lane.events) {
        worker.postMessage({
          showId,
          bytes: event.bytes,
          postedAt: performance.now(),
          takeSeq: event.takeSeq,
        });
      }
    }
  }
  await syncAll();
}
const tFeed = performance.now();

const results = await Promise.all(
  [...workers.values()].map(
    (worker) =>
      new Promise((resolve) => {
        const onMessage = (msg) => {
          if (msg.type === 'done') {
            worker.off('message', onMessage);
            resolve(msg);
          }
        };
        worker.on('message', onMessage);
        worker.postMessage({ type: 'end' });
      }),
  ),
);
const tDrain = performance.now();
await Promise.all([...workers.values()].map((w) => w.terminate()));

const assembly = [];
const e2e = [];
const perLaneAssembly = new Map(STREAMS.map((s) => [s.streamId, []]));
const perLaneE2e = new Map(STREAMS.map((s) => [s.streamId, []]));
let mismatched = 0;
let released = 0;
for (const result of results) {
  if (result.errors.length !== 0) {
    throw new Error(`lane ${result.streamId} errors: ${result.errors.slice(0, 3).join(', ')}`);
  }
  for (const release of result.releases) {
    released++;
    const expected = truth.get(`${release.showId}:${result.streamId}`).get(release.takeId);
    if (
      expected === undefined ||
      expected.noteCount !== release.noteCount ||
      notesHash(expected.notes) !== release.notesHash
    ) {
      mismatched++;
      continue;
    }
    // Collected -> playable: from the take's final byte reaching the transport
    // to the take being playable.  No sample is excluded; every released take
    // has a final byte, whether that byte is data or a token fragment.
    if (release.collectedAt < 0) throw new Error('release has no transport timestamp');
    const latency = release.readyAt - release.collectedAt;
    if (latency < 0) throw new Error('negative latency: readyAt < collectedAt');
    e2e.push(latency);
    perLaneE2e.get(result.streamId).push(latency);
    // Secondary: lane-local data-complete -> playable, where the token trails.
    if (release.dataCompleteAt >= 0) {
      const a = release.readyAt - release.dataCompleteAt;
      if (a < 0) throw new Error('negative assembly latency');
      assembly.push(a);
      perLaneAssembly.get(result.streamId).push(a);
    }
  }
}

const expectedReleases = shows * STREAMS.length * 3;
const perLane = STREAMS.map(({ streamId, name }) => ({
  streamId,
  name,
  collectedToPlayable: stats(perLaneE2e.get(streamId)),
  assemblyWhenTokenTrails: stats(perLaneAssembly.get(streamId)),
}));
const summary = {
  shows,
  lanes: STREAMS.length,
  cores: cpuSet,
  pinned,
  batchShows: BATCH_SHOWS,
  expectedReleases,
  released,
  mismatched,
  collectedToPlayable: stats(e2e),
  assemblyWhenTokenTrails: stats(assembly),
  perLane,
  feedMs: round(tFeed - t0),
  drainMs: round(tDrain - tFeed),
};
console.log(JSON.stringify(summary, null, 2));

const failures = [];
if (!pinned) failures.push('could not pin process with taskset');
if (released !== expectedReleases) failures.push(`released ${released}/${expectedReleases}`);
if (mismatched !== 0) failures.push(`${mismatched} note-count mismatches`);
if (e2e.length !== expectedReleases) failures.push(`${e2e.length} collected->playable samples`);
for (const lane of perLane) {
  if (lane.collectedToPlayable.samples !== released / STREAMS.length) {
    failures.push(`${lane.name}: ${lane.collectedToPlayable.samples} samples`);
  }
  if (lane.collectedToPlayable.p95 >= 85) {
    failures.push(`${lane.name}: p95 ${lane.collectedToPlayable.p95}ms >= 85ms`);
  }
}
if (failures.length !== 0) {
  console.error(`FAIL: ${failures.join('; ')}`);
  process.exitCode = 1;
} else {
  const worst = perLane.reduce(
    (w, lane) => (lane.collectedToPlayable.p95 > w.collectedToPlayable.p95 ? lane : w),
    perLane[0],
  );
  console.log(
    `OK: every lane collected->playable p95 < 85ms over ${e2e.length} takes ` +
      `(worst ${worst.name} p95 ${worst.collectedToPlayable.p95}ms)`,
  );
}
