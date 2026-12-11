// Four-core retrieval gate: 120,000 measures sharded across four lane-search
// workers; the first 20 practice segments must reach reviewable state within
// 1.4 s.  The process is pinned to cores 0-3 with taskset when available, so
// the measurement matches the stated quad-core constraint.
//
// Usage: node scripts/practice-bench.mjs [measures] [cores]

import { Worker } from 'node:worker_threads';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { STREAMS } from '../src/synth.mjs';
import {
  MeasureCatalog,
  generateScaleMarks,
  materializeRoundFromHits,
  retrieveReviewRound,
} from '../src/measure-search.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const WORKER = join(HERE, 'practice-search-worker.mjs');
const BUDGET_MS = 1400;
const FIRST_ROUND = 20;

const totalMeasures = Number.parseInt(process.argv[2] ?? '120000', 10);
const coreCount = Number.parseInt(process.argv[3] ?? '4', 10);
if (!Number.isInteger(totalMeasures) || totalMeasures <= 0) throw new Error('measures must be positive');
if (!Number.isInteger(coreCount) || coreCount <= 0) throw new Error('cores must be positive');
const coreList = Array.from({ length: coreCount }, (_, i) => i).join(',');

function pinProcess() {
  try {
    execFileSync('taskset', ['-pc', coreList, String(process.pid)], { stdio: 'ignore' });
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

function round3(x) {
  return Math.round(x * 1000) / 1000;
}

const pinned = pinProcess();
const cpuSet = allowedCpus();

const laneOrder = new Map(STREAMS.map((lane, index) => [lane.streamId, index]));
const marks = generateScaleMarks({ totalMeasures, count: 48 });
const confirmedGroups = marks.filter((m) => m.status === 1).length;

// Single-thread reference path (full scan in this process).
const tSync0 = performance.now();
const catalog = MeasureCatalog.generate(totalMeasures);
const syncRound = retrieveReviewRound({ catalog, declarations: marks, limit: FIRST_ROUND, laneOrder });
const syncMs = performance.now() - tSync0;

// Quad-core worker path.
const workers = [];
for (let i = 0; i < coreCount; i++) {
  const worker = new Worker(WORKER, { workerData: { shardIndex: i, shardCount: coreCount } });
  await new Promise((resolve, reject) => {
    worker.once('online', resolve);
    worker.once('error', reject);
  });
  workers.push(worker);
}

let warmupId = 0;
await Promise.all(
  workers.map(
    (worker) =>
      new Promise((resolve) => {
        const id = ++warmupId;
        const onMessage = (msg) => {
          if (msg.type === 'warmup-ok' && msg.id === id) {
            worker.off('message', onMessage);
            resolve();
          }
        };
        worker.on('message', onMessage);
        worker.postMessage({ type: 'warmup', id });
      }),
  ),
);

let searchId = 0;
function runWorkerRound() {
  const id = ++searchId;
  const startedAt = performance.now();
  return new Promise((resolve, reject) => {
    const results = [];
    const timer = setTimeout(() => reject(new Error('worker search timed out')), 10000);
    const onMessage = (msg) => {
      if (msg.type !== 'search-result' || msg.id !== id) return;
      results.push(msg);
      if (results.length === workers.length) {
        clearTimeout(timer);
        for (const worker of workers) worker.off('message', onMessage);
        const hits = results.flatMap((r) => r.hits);
        const merged = materializeRoundFromHits({
          declarations: marks,
          hits,
          limit: FIRST_ROUND,
          laneOrder,
        });
        const reviewableAt = performance.now();
        resolve({
          toReviewableMs: reviewableAt - startedAt,
          workerScanMaxMs: Math.max(...results.map((r) => r.scanMs)),
          workerShardMaxMs: Math.max(...results.map((r) => r.shardMs)),
          scanned: results.reduce((sum, r) => sum + r.scanned, 0),
          hits: hits.length,
          segments: merged.segments,
          quarantine: merged.quarantine.length,
        });
      }
    };
    workers.forEach((worker, shardIndex) => {
      worker.on('message', onMessage);
      worker.postMessage({ type: 'search', id, totalMeasures, shardIndex, shardCount: coreCount, marks, seed: 0x5c4a1 });
    });
  });
}

const round = await runWorkerRound();
await Promise.all(workers.map((worker) => worker.terminate()));

const ensembleInFirst20 = round.segments.filter((s) => s.kind === 'ensemble').length;
const summary = {
  measures: totalMeasures,
  cores: coreCount,
  cpuSet,
  pinned,
  scaleDeclarations: marks.length,
  confirmedDeclarationRecords: confirmedGroups,
  firstRoundLimit: FIRST_ROUND,
  workerScannedMeasures: round.scanned,
  matchedSlots: round.hits,
  firstRoundSegments: round.segments.length,
  ensembleInFirstRound: ensembleInFirst20,
  syncInProcessMs: round3(syncMs),
  workerScanMaxMs: round3(round.workerScanMaxMs),
  workerShardBuildMaxMs: round3(round.workerShardMaxMs),
  workerToReviewableMs: round3(round.toReviewableMs),
  budgetMs: BUDGET_MS,
  firstSegmentOrder: round.segments.slice(0, 5).map((s) => ({ id: s.id, kind: s.kind, laneIds: s.laneIds })),
};
console.log(JSON.stringify(summary, null, 2));

const failures = [];
if (!pinned) failures.push(`could not pin process to cores ${coreList} with taskset`);
if (round.scanned !== totalMeasures) failures.push(`shards scanned ${round.scanned}/${totalMeasures} measures`);
if (round.segments.length !== FIRST_ROUND) failures.push(`first round produced ${round.segments.length}/${FIRST_ROUND} segments`);
if (round.toReviewableMs >= BUDGET_MS) failures.push(`first round took ${round3(round.toReviewableMs)}ms >= ${BUDGET_MS}ms`);
if (syncRound.segments.length !== FIRST_ROUND) failures.push(`sync path produced ${syncRound.segments.length}/${FIRST_ROUND}`);
if (failures.length !== 0) {
  console.error(`FAIL: ${failures.join('; ')}`);
  process.exitCode = 1;
} else {
  console.log(
    `OK: ${FIRST_ROUND} reviewable segments over ${totalMeasures} measures on ${coreCount} cores in ` +
      `${round3(round.toReviewableMs)}ms (budget ${BUDGET_MS}ms; in-process scan ${round3(syncMs)}ms)`,
  );
}
