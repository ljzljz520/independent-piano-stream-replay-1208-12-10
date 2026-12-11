import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  MeasureCatalog,
  generateScaleMarks,
  retrieveReviewRound,
} from '../src/measure-search.mjs';

// The task's performance contract: searching 120,000 measures on a quad-core
// machine, the first round of 20 practice segments must be reviewable within
// 1.4 s.  The worker-pool implementation is exercised by
// `scripts/practice-bench.mjs` (pinned to cores 0-3); this test locks the
// in-process retrieval path and the arithmetic of the first round.
test('120k-measure retrieval builds the first 20 reviewable segments under 1.4s', () => {
  const totalMeasures = 120000;
  const catalog = MeasureCatalog.generate(totalMeasures);
  assert.equal(catalog.size, totalMeasures);

  const marks = generateScaleMarks({ totalMeasures, count: 48 });
  const laneOrder = new Map([[0x11, 0], [0x22, 1], [0x33, 2]]);

  const started = performance.now();
  const round = retrieveReviewRound({ catalog, declarations: marks, limit: 20, laneOrder });
  const elapsedMs = performance.now() - started;

  assert.equal(round.scannedMeasures, totalMeasures);
  assert.equal(round.segments.length, 20);
  // Canonical score order within the first round.
  for (let i = 1; i < round.segments.length; i++) {
    const prev = round.segments[i - 1];
    const cur = round.segments[i];
    assert.ok(
      prev.measure < cur.measure ||
        (prev.measure === cur.measure && prev.beat <= cur.beat),
      'first round stays in score order',
    );
  }
  // Every first-round segment is anchored to a real catalog measure.
  assert.ok(round.segments.every((segment) => segment.closedEvents.length > 0));
  assert.ok(elapsedMs < 1400, `first round took ${elapsedMs.toFixed(1)}ms, budget 1400ms`);
});

test('scale-scale grouping path collapses tripled all-hands slots', () => {
  const catalog = MeasureCatalog.generate(200);
  const marks = [
    { markId: 1, streamId: 0x11, takeId: 1, takeSeq: 0, measure: 12, beat: 0, status: 1 },
    { markId: 2, streamId: 0x22, takeId: 1, takeSeq: 0, measure: 12, beat: 0, status: 1 },
    { markId: 3, streamId: 0x33, takeId: 1, takeSeq: 0, measure: 12, beat: 0, status: 1 },
    { markId: 4, streamId: 0x11, takeId: 2, takeSeq: 1, measure: 40, beat: 2, status: 1 },
  ];
  const round = retrieveReviewRound({ catalog, declarations: marks, limit: 20, laneOrder: new Map([[0x11, 0], [0x22, 1], [0x33, 2]]) });
  assert.equal(round.segments.length, 2);
  const ensemble = round.segments[0];
  assert.equal(ensemble.kind, 'ensemble');
  assert.deepEqual(ensemble.laneIds, [0x11, 0x22, 0x33]);
  assert.deepEqual(ensemble.markIds, [1, 2, 3]);
  assert.equal(round.segments[1].kind, 'personal');
});
