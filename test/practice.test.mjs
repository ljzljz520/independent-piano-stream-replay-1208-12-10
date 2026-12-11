import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { PracticeAssistant, PracticeError, buildPracticeSegments, groupConfirmedMarks } from '../src/practice.mjs';
import { OverviewSession } from '../src/session.mjs';
import { LaneAssembler } from '../src/lane.mjs';
import {
  FRAME_MARK,
  FrameDecoder,
  decodeDeclaration,
  encodeMarkFrame,
  MARK_STATUS_CONFIRMED,
  MARK_STATUS_TENTATIVE,
} from '../src/protocol.mjs';
import { feedByteInterleaved, concatFrames } from '../src/stream-replay.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const acceptance = JSON.parse(
  readFileSync(join(HERE, '..', 'fixtures', 'practice-acceptance.json'), 'utf8'),
);

const LANES = acceptance.session.lanes;
const LANE_IDS = LANES.map((lane) => lane.streamId);

// Independent hard-coded score order for the 30-mark acceptance dataset:
// 6 all-hands slots (three lane records each) + 12 solo marks.
const EXPECTED_QUEUE = [
  { measure: 2, beat: 0, kind: 'ensemble', lanes: [17, 34, 51], marks: [1, 2, 3] },
  { measure: 3, beat: 1, kind: 'personal', lanes: [17], marks: [19] },
  { measure: 5, beat: 3, kind: 'personal', lanes: [34], marks: [25] },
  { measure: 7, beat: 2, kind: 'ensemble', lanes: [17, 34, 51], marks: [4, 5, 6] },
  { measure: 9, beat: 0, kind: 'personal', lanes: [17], marks: [20] },
  { measure: 11, beat: 2, kind: 'personal', lanes: [51], marks: [28] },
  { measure: 13, beat: 1, kind: 'ensemble', lanes: [17, 34, 51], marks: [7, 8, 9] },
  { measure: 16, beat: 2, kind: 'personal', lanes: [17], marks: [21] },
  { measure: 18, beat: 0, kind: 'personal', lanes: [34], marks: [26] },
  { measure: 21, beat: 3, kind: 'ensemble', lanes: [17, 34, 51], marks: [10, 11, 12] },
  { measure: 24, beat: 1, kind: 'personal', lanes: [17], marks: [22] },
  { measure: 29, beat: 1, kind: 'personal', lanes: [51], marks: [29] },
  { measure: 33, beat: 0, kind: 'ensemble', lanes: [17, 34, 51], marks: [13, 14, 15] },
  { measure: 38, beat: 3, kind: 'personal', lanes: [17], marks: [23] },
  { measure: 42, beat: 1, kind: 'personal', lanes: [34], marks: [27] },
  { measure: 47, beat: 2, kind: 'ensemble', lanes: [17, 34, 51], marks: [16, 17, 18] },
  { measure: 55, beat: 0, kind: 'personal', lanes: [17], marks: [24] },
  { measure: 58, beat: 3, kind: 'personal', lanes: [51], marks: [30] },
];

function expectedManifest() {
  return {
    lanes: LANES,
    takeCount: acceptance.manifest.closedTakes,
    declarations: acceptance.manifest.markFrames,
    confirmedMarks: acceptance.manifest.confirmedMarks,
    tentativeMarks: acceptance.manifest.tentativeMarks,
  };
}

// Feed start/data whole per lane, then cut every END tail frame and every MARK
// declaration frame into single bytes and interleave them round-robin by piano.
function replayByteInterleaved(assistant) {
  const images = new Map(LANES.map((lane) => [lane.streamId, { prereq: [], sliced: [] }]));
  for (const event of acceptance.recording.events) {
    const image = images.get(event.streamId);
    if (!image) continue;
    const buf = Buffer.from(event.bytes, 'base64');
    if (event.type === 'end') image.sliced.push(buf);
    else image.prereq.push(buf);
  }
  for (const markEvent of acceptance.markEvents) {
    images.get(markEvent.streamId).sliced.push(Buffer.from(markEvent.bytes, 'base64'));
  }
  for (const lane of LANES) {
    for (const frame of images.get(lane.streamId).prereq) assistant.ingest(lane.streamId, frame);
  }
  const stats = feedByteInterleaved(
    assistant,
    LANES.map((lane) => ({ streamId: lane.streamId, bytes: concatFrames(images.get(lane.streamId).sliced) })),
  );
  return stats;
}

function fullAssistant({ returnedIds = [], expected = expectedManifest() } = {}) {
  const assistant = new PracticeAssistant({ lanes: LANES, expected, returnedIds });
  const stats = replayByteInterleaved(assistant);
  return { assistant, stats };
}

test('mark declaration frames round-trip through the binary codec', () => {
  const frame = encodeMarkFrame({
    streamId: 0x11,
    markId: 7,
    takeId: 0x9000,
    takeSeq: 2,
    measure: 120000,
    beat: 3,
    status: MARK_STATUS_CONFIRMED,
    groupKey: 'E-12',
  });
  assert.equal(frame[2], FRAME_MARK);
  const decoder = new FrameDecoder();
  const frames = decoder.feed(frame);
  assert.equal(frames.length, 1);
  assert.equal(frames[0].type, FRAME_MARK);
  const decl = decodeDeclaration(frames[0].payload);
  assert.deepEqual(decl, {
    markId: 7,
    takeId: 0x9000,
    takeSeq: 2,
    measure: 120000,
    beat: 3,
    status: MARK_STATUS_CONFIRMED,
    flags: 0,
    groupKey: 'E-12',
  });
});

test('a mark frame fed one byte at a time is reassembled and collected by its lane', () => {
  const markFrame = encodeMarkFrame({
    streamId: 0x22,
    markId: 42,
    takeId: 0x9005,
    takeSeq: 1,
    measure: 17,
    beat: 2,
    status: MARK_STATUS_TENTATIVE,
  });
  const lane = new LaneAssembler(0x22);
  for (const byte of markFrame) lane.feed(Buffer.from([byte]));
  assert.equal(lane.errors.length, 0, lane.errors.map((e) => e.message).join(';'));
  assert.equal(lane.marks.length, 1);
  assert.equal(lane.marks[0].markId, 42);
  assert.equal(lane.marks[0].status, MARK_STATUS_TENTATIVE);
  assert.equal(lane.marks[0].streamId, 0x22);
});

test('byte-wise interleaved declarations + closed tail tokens reproduce the whole session', () => {
  const { assistant, stats } = fullAssistant();
  assert.ok(stats.bytesFed > 1000, 'the sliced phase must feed every byte individually');
  assert.equal(stats.calls, stats.bytesFed);
  assert.equal(assistant.session.errors.length, 0, assistant.session.errors.map((e) => e.message).join(';'));
  assert.equal(assistant.session.released.length, 9);
  assert.equal(assistant.declarations.length, 34);
  // Every closed take keeps its exact decoded notes despite 1-byte interleaving.
  for (const truth of acceptance.recording.takes) {
    const released = assistant.session.released.find(
      (take) => take.streamId === truth.streamId && take.takeId === truth.takeId,
    );
    assert.ok(released, `take ${truth.takeId} released`);
    assert.deepEqual(released.notes, truth.notes);
  }
});

test('review queue reproduces the closed score order and the exact 30/6/12 accounting', () => {
  const { assistant } = fullAssistant();
  assert.throws(() => assistant.reviewQueue(), (err) => err.code === 'SESSION_NOT_COMPLETE');
  const queue = assistant.seal();
  assert.equal(queue.length, EXPECTED_QUEUE.length);
  queue.forEach((segment, i) => {
    const expected = EXPECTED_QUEUE[i];
    assert.equal(segment.measure, expected.measure, `segment ${i} measure`);
    assert.equal(segment.beat, expected.beat, `segment ${i} beat`);
    assert.equal(segment.kind, expected.kind, `segment ${i} kind`);
    assert.deepEqual(segment.laneIds, expected.lanes, `segment ${i} lanes`);
    assert.deepEqual(segment.markIds, expected.marks, `segment ${i} mark ids`);
    assert.equal(segment.orderIndex, i);
    assert.equal(segment.id, `practice:m${expected.measure}:b${expected.beat}`);
  });
  const stats = assistant.stats();
  assert.equal(stats.confirmedMarks, 30);
  assert.equal(stats.tentativeMarks, 4);
  assert.equal(stats.ensembleSegments, 6);
  assert.equal(stats.personalSegments, 12);
  assert.equal(
    queue.flatMap((s) => s.markIds).length,
    30,
    'all 30 confirmed declarations are represented once',
  );
});

test('queue order is independent of declaration arrival order', () => {
  const shuffled = [...acceptance.declarations].reverse();
  const laneOrder = new Map(LANES.map((lane, i) => [lane.streamId, i]));
  const built = buildPracticeSegments({
    declarations: shuffled.map((d) => ({ ...d, status: d.statusCode })),
    releasedTakes: acceptance.recording.takes.map((t) => ({
      streamId: t.streamId,
      takeId: t.takeId,
      takeSeq: t.takeSeq,
      notes: t.notes,
      notesHash: 0,
    })),
    laneOrder,
  });
  assert.deepEqual(
    built.segments.map((s) => [s.measure, s.beat, s.kind, s.laneIds, s.markIds]),
    EXPECTED_QUEUE.map((e) => [e.measure, e.beat, e.kind, e.lanes, e.marks]),
  );
});

test('tentative marks never enter the queue even at a confirmed ensemble slot', () => {
  const { assistant } = fullAssistant();
  const queue = assistant.seal();
  const tentativeIds = new Set(acceptance.declarations.filter((d) => d.status === 'tentative').map((d) => d.markId));
  assert.equal(tentativeIds.size, 4);
  for (const segment of queue) {
    for (const markId of segment.markIds) assert.ok(!tentativeIds.has(markId), `tentative ${markId} leaked`);
  }
  assert.equal(assistant.tentative.length, 4);
  // T1 (id 101) shares E1's coordinate m2:b0 but is not part of the ensemble.
  const e1 = queue[0];
  assert.deepEqual(e1.markIds, [1, 2, 3]);
});

test('each segment carries the exact closed take notes for coach audition', () => {
  const { assistant } = fullAssistant();
  const queue = assistant.seal();
  for (const segment of queue) {
    for (const event of segment.closedEvents) {
      const take = assistant.session.released.find(
        (t) => t.streamId === event.streamId && t.takeSeq === event.takeSeq,
      );
      assert.ok(take, `anchor take ${event.streamId}:${event.takeSeq} is closed`);
      assert.deepEqual(event.notes, take.notes);
      assert.equal(event.notesHash, take.notesHash);
    }
  }
});

test('no finalization before the whole session is collected', () => {
  const assistant = new PracticeAssistant({ lanes: LANES, expected: expectedManifest() });
  // Feed only lane 0's start/data frames: no tails, no marks.
  for (const event of acceptance.recording.events.filter(
    (e) => e.streamId === LANE_IDS[0] && e.type !== 'end',
  )) {
    assistant.ingest(LANE_IDS[0], Buffer.from(event.bytes, 'base64'));
  }
  const report = assistant.checkCompleteness();
  assert.equal(report.complete, false);
  assert.ok(report.reasons.some((r) => r.includes('closed takes')));
  assert.throws(() => assistant.seal(), (err) => err.code === 'SESSION_NOT_COMPLETE');
  assert.throws(() => assistant.reviewQueue(), (err) => err.code === 'SESSION_NOT_COMPLETE');
  assert.throws(() => assistant.autoDispatch(), (err) => err.code === 'SESSION_NOT_COMPLETE');
  assert.equal(assistant.queue, null);
});

test('a confirmed mark anchored to an unclosed take is quarantined, not fabricated', () => {
  const session = new OverviewSession({ lanes: LANES });
  const assistant = new PracticeAssistant({ session });
  assistant.addDeclaration({
    markId: 900,
    streamId: 0x11,
    takeId: 0x9999,
    takeSeq: 7,
    measure: 1,
    beat: 0,
    status: 'confirmed',
  });
  const report = assistant.checkCompleteness();
  // No manifest => only protocol errors matter; seal builds and quarantines.
  assert.equal(report.complete, true);
  const queue = assistant.seal();
  assert.equal(queue.length, 0);
  assert.equal(assistant.quarantine.length, 1);
  assert.equal(assistant.quarantine[0].reason, 'ANCHOR_EVENT_NOT_CLOSED');
});

test('coach approve gate then autoDispatch sends approved segments once', () => {
  const { assistant } = fullAssistant();
  const queue = assistant.seal();
  // Nothing is dispatchable before coach review.
  assert.deepEqual(assistant.autoDispatch(), []);
  assert.throws(() => assistant.dispatchSegment(queue[0].id), (err) => err.code === 'NOT_COACH_APPROVED');
  for (const segment of queue) assistant.coachApprove(segment.id);
  const receipts = assistant.autoDispatch();
  assert.equal(receipts.length, 18);
  assert.equal(assistant.dispatches.length, 18);
  // Ensemble orders are single copies covering three pianos.
  for (const receipt of receipts) {
    const segment = queue.find((s) => s.id === receipt.segmentId);
    if (segment.kind === 'ensemble') {
      assert.equal(receipt.copies, 1);
      assert.deepEqual(receipt.laneIds, [17, 34, 51]);
    } else {
      assert.equal(receipt.copies, 1);
      assert.equal(receipt.laneIds.length, 1);
    }
  }
  // Idempotent: a second automatic sweep creates no duplicate orders.
  assert.deepEqual(assistant.autoDispatch(), []);
  assert.equal(assistant.dispatches.length, 18);
});

test('manually returned items are permanently blacklisted from automatic dispatch', () => {
  const { assistant } = fullAssistant();
  const queue = assistant.seal();
  const returnedId = queue[6].id; // E3 ensemble slot m13:b1
  assistant.coachReturn(returnedId, '教练试听后退回');
  for (const segment of queue) {
    if (segment.id !== returnedId) assistant.coachApprove(segment.id);
  }
  const receipts = assistant.autoDispatch();
  assert.equal(receipts.length, 17);
  assert.ok(!receipts.some((r) => r.segmentId === returnedId));
  assert.equal(assistant.isAutoDispatchBlocked(returnedId), true);
  assert.throws(() => assistant.dispatchSegment(returnedId), (err) => err.code === 'ITEM_RETURNED_BLOCKED');
  // Repeated sweeps keep skipping it.
  assert.deepEqual(assistant.autoDispatch(), []);

  // A rebuilt assistant in a later round inherits the ledger and still blocks.
  const ledger = assistant.exportState();
  assert.deepEqual(ledger.returnedIds, [returnedId]);
  const rebuilt = new PracticeAssistant({ lanes: LANES, returnedIds: ledger.returnedIds });
  replayByteInterleaved(rebuilt);
  const rebuiltQueue = rebuilt.seal();
  assert.equal(rebuilt.segmentsById.get(returnedId).state, 'returned');
  for (const segment of rebuiltQueue) rebuilt.coachApprove(segment.id);
  const rebuiltReceipts = rebuilt.autoDispatch();
  assert.equal(rebuiltReceipts.length, 17);
  assert.ok(!rebuiltReceipts.some((r) => r.segmentId === returnedId));
});

test('Chinese coach verdicts and JSON-style declarations are accepted', () => {
  const assistant = new PracticeAssistant({ lanes: LANES });
  const mark = assistant.addDeclaration({
    id: 1,
    lane: 'piano',
    takeId: 0x9000,
    takeSeq: 0,
    bar: 4,
    beatIndex: 1,
    state: 'confirmed',
  });
  assert.equal(mark.streamId, 0x11);
  assert.equal(mark.measure, 4);
  assert.equal(mark.beat, 1);
  assert.equal(mark.status, MARK_STATUS_CONFIRMED);
  // Feed the real take 0 of piano so the mark anchors to a closed event.
  const truth = acceptance.recording.takes.find((t) => t.streamId === 0x11 && t.takeSeq === 0);
  const laneEvents = acceptance.recording.events.filter(
    (e) => e.streamId === 0x11 && e.bytes && isTakeEvent(e, truth.takeId),
  );
  for (const event of laneEvents) assistant.ingest(0x11, Buffer.from(event.bytes, 'base64'));
  const queue = assistant.seal();
  assert.equal(queue.length, 1);
  assistant.coachReview(queue[0].id, '通过');
  assert.equal(assistant.autoDispatch().length, 1);

  const second = new PracticeAssistant({ lanes: LANES });
  second.addDeclaration({ id: 2, lane: '钢琴', takeId: truth.takeId, takeSeq: 0, measure: 9, beat: 0, confirmed: false });
  second.session.released.push(...assistant.session.released.filter((t) => t.streamId === 0x11));
  const q2 = second.seal();
  assert.equal(q2.length, 0, 'a lone tentative declaration yields no segment');
  assert.equal(second.tentative.length, 1);
});

function isTakeEvent(event, takeId) {
  const buf = Buffer.from(event.bytes, 'base64');
  return buf.length >= 16 && buf.readUInt32LE(8) === takeId;
}

test('grouping collapses coincident per-lane marks regardless of input order', () => {
  const marks = [
    { markId: 3, streamId: 0x33, measure: 10, beat: 0, status: MARK_STATUS_CONFIRMED },
    { markId: 1, streamId: 0x11, measure: 10, beat: 0, status: MARK_STATUS_CONFIRMED },
    { markId: 2, streamId: 0x22, measure: 10, beat: 0, status: MARK_STATUS_CONFIRMED },
    { markId: 4, streamId: 0x11, measure: 11, beat: 0, status: MARK_STATUS_CONFIRMED },
  ];
  const groups = groupConfirmedMarks(marks);
  assert.equal(groups.length, 2);
  const slot = groups.find((g) => g.slotKey === 'm10:b0');
  assert.equal(slot.laneSet.size, 3);
});

test('PracticeError carries the machine-readable code', () => {
  const err = new PracticeError('boom', 'SOME_CODE');
  assert.ok(err instanceof Error);
  assert.equal(err.code, 'SOME_CODE');
});
