// Shard worker for the 120k-measure practice retrieval bench.
//
// Each of the four workers owns one contiguous quarter of the measure catalog
// and runs the full linear scan over its shard.  Collective slots share one
// measure coordinate across lanes, and sharding is by measure range, so every
// declaration of a grouped slot lands in the same shard; the driver only merges
// and builds the first reviewable round.

import { parentPort } from 'node:worker_threads';
import { MeasureCatalog } from '../src/measure-search.mjs';

parentPort.on('message', (msg) => {
  if (msg.type === 'warmup') {
    parentPort.postMessage({ type: 'warmup-ok', id: msg.id });
    return;
  }
  if (msg.type !== 'search') return;
  const { id, totalMeasures, shardIndex, shardCount, marks, seed } = msg;
  const start = Math.floor((totalMeasures * shardIndex) / shardCount);
  const end = Math.floor((totalMeasures * (shardIndex + 1)) / shardCount);
  const t0 = performance.now();
  const catalog = MeasureCatalog.generateRange(start, end, seed);
  const scanStart = performance.now();
  const hits = catalog.scanSlots(marks);
  const scanMs = performance.now() - scanStart;
  const buildMs = performance.now() - t0;
  parentPort.postMessage({
    type: 'search-result',
    id,
    shardIndex,
    start,
    end,
    scanned: catalog.size,
    scanMs: Math.round(scanMs * 1000) / 1000,
    shardMs: Math.round(buildMs * 1000) / 1000,
    hits: hits.map((hit) => ({
      measure: hit.measure,
      matchedBeats: hit.matchedBeats,
      notes: hit.catalog.notes,
    })),
  });
});
