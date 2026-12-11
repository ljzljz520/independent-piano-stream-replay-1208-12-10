// End-to-end acceptance driver for the makeup-practice assistant.
//
// Replays fixtures/practice-acceptance.json exactly the way the streaming
// contract requires: the wrong-beat declaration frames and every closed-take
// END tail frame are reduced to single bytes and interleaved one byte at a
// time across the three pianos.  Then it exercises the full coach workflow and
// every numeric/safety gate from the task brief:
//
//   - 30 confirmed marks -> 18 segments (6 all-hands slots collapsed to 6
//     single ensemble orders + 12 personal); 4 tentative marks excluded;
//   - queue order reproduces the closed score timeline and segment notes are
//     the exact released take notes;
//   - no finalization before the whole session is collected;
//   - coach-returned segment is never auto-dispatched, even in a rebuilt
//     assistant carrying the persisted return ledger;
//   - 120k-measure first-round retrieval stays under 1.4 s in-process.
//
// Usage: node scripts/acceptance.mjs

import { readFileSync, writeFileSync, readFileSync as readJson, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PracticeAssistant } from '../src/practice.mjs';
import { feedByteInterleaved, concatFrames } from '../src/stream-replay.mjs';
import { MeasureCatalog, generateScaleMarks, retrieveReviewRound } from '../src/measure-search.mjs';

const FIXTURE_PATH = new URL('../fixtures/practice-acceptance.json', import.meta.url);
const fixture = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8'));

const failures = [];
const passes = [];
function check(name, condition, detail = '') {
  if (condition) {
    passes.push(name);
    console.log(`  PASS  ${name}${detail ? ` — ${detail}` : ''}`);
  } else {
    failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
    console.error(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function replayFixture(assistant) {
  const lanes = fixture.session.lanes;
  const images = new Map(lanes.map((lane) => [lane.streamId, { prereq: [], tail: [] }]));
  for (const event of fixture.recording.events) {
    const image = images.get(event.streamId);
    if (image === undefined) continue;
    const buf = Buffer.from(event.bytes, 'base64');
    if (event.type === 'end') image.tail.push(buf);
    else image.prereq.push(buf);
  }
  for (const markEvent of fixture.markEvents) {
    const image = images.get(markEvent.streamId);
    if (image === undefined) continue;
    image.tail.push(Buffer.from(markEvent.bytes, 'base64'));
  }
  for (const lane of lanes) {
    const image = images.get(lane.streamId);
    for (const frame of image.prereq) assistant.ingest(lane.streamId, frame);
  }
  const slicedLanes = lanes.map((lane) => ({
    streamId: lane.streamId,
    bytes: concatFrames(images.get(lane.streamId).tail),
  }));
  const stats = feedByteInterleaved(assistant, slicedLanes);
  return stats;
}

function manifestExpected() {
  return {
    lanes: fixture.session.lanes,
    takeCount: fixture.manifest.closedTakes,
    declarations: fixture.manifest.markFrames,
    confirmedMarks: fixture.manifest.confirmedMarks,
    tentativeMarks: fixture.manifest.tentativeMarks,
  };
}

console.log('1) byte-wise interleaved streaming replay');
const assistant = new PracticeAssistant({ lanes: fixture.session.lanes, expected: manifestExpected() });
const streamStats = replayFixture(assistant);
console.log(
  `  sliced phase: ${streamStats.bytesFed} single-byte feeds across ${streamStats.lanes} pianos ` +
    `(longest lane image ${streamStats.maxLength} bytes)`,
);
check('stream replay has no protocol errors', assistant.session.errors.length === 0,
  assistant.session.errors.slice(0, 2).map((e) => e.code).join(','));
check('all 9 closed takes released', assistant.session.released.length === fixture.manifest.closedTakes,
  `${assistant.session.released.length}/${fixture.manifest.closedTakes}`);
check('all 34 declarations decoded from bytes', assistant.declarations.length === fixture.manifest.markFrames,
  `${assistant.declarations.length}/${fixture.manifest.markFrames}`);
check('released take notes match fixture truth', assistant.session.released.every((take) => {
  const truth = fixture.recording.takes.find((t) => t.streamId === take.streamId && t.takeId === take.takeId);
  return truth !== undefined && JSON.stringify(truth.notes) === JSON.stringify(take.notes);
}));

console.log('2) no early finalization before the whole session is collected');
const partial = new PracticeAssistant({ lanes: fixture.session.lanes, expected: manifestExpected() });
for (const lane of fixture.session.lanes) {
  for (const event of fixture.recording.events.filter((e) => e.streamId === lane.streamId && e.type !== 'end')) {
    partial.ingest(lane.streamId, Buffer.from(event.bytes, 'base64'));
  }
}
const partialReport = partial.checkCompleteness();
check('partial feed fails completeness', partialReport.complete === false, partialReport.reasons.join('; '));
let earlySealCode = null;
try {
  partial.seal();
} catch (err) {
  earlySealCode = err.code;
}
check('seal on partial session throws SESSION_NOT_COMPLETE', earlySealCode === 'SESSION_NOT_COMPLETE', earlySealCode);
let earlyQueueCode = null;
try {
  partial.reviewQueue();
} catch (err) {
  earlyQueueCode = err.code;
}
check('reviewQueue before seal throws SESSION_NOT_COMPLETE', earlyQueueCode === 'SESSION_NOT_COMPLETE', earlyQueueCode);
let earlyDispatchCode = null;
try {
  partial.autoDispatch();
} catch (err) {
  earlyDispatchCode = err.code;
}
check('autoDispatch before seal throws SESSION_NOT_COMPLETE', earlyDispatchCode === 'SESSION_NOT_COMPLETE', earlyDispatchCode);

console.log('3) finalize and reproduce the closed score order');
const queue = assistant.seal();
check('sealed queue has 18 segments', queue.length === fixture.manifest.expectedSegments, `${queue.length}`);
check('6 ensemble segments', assistant.stats().ensembleSegments === 6, `${assistant.stats().ensembleSegments}`);
check('12 personal segments', assistant.stats().personalSegments === 12, `${assistant.stats().personalSegments}`);
const actualOrder = queue.map((s) => ({
  id: s.id, kind: s.kind, laneIds: s.laneIds, markIds: s.markIds,
}));
const expectedOrder = fixture.expected.order.map((s) => ({
  id: s.id, kind: s.kind, laneIds: s.laneIds, markIds: s.markIds,
}));
check('queue order/ids/kinds/lanes/marks match acceptance expected order',
  JSON.stringify(actualOrder) === JSON.stringify(expectedOrder));
check('queue is strictly ordered by measure then beat', queue.every((s, i) => i === 0 ||
  (queue[i - 1].measure < s.measure ||
    (queue[i - 1].measure === s.measure && queue[i - 1].beat <= s.beat))));
const tentativeIds = new Set(fixture.declarations.filter((d) => d.status === 'tentative').map((d) => d.markId));
check('no tentative mark reaches the queue', queue.every((s) => s.markIds.every((id) => !tentativeIds.has(id))));
check('all 30 confirmed marks are represented exactly once',
  queue.flatMap((s) => s.markIds).sort((a, b) => a - b).join(',') ===
    fixture.declarations.filter((d) => d.status === 'confirmed').map((d) => d.markId).sort((a, b) => a - b).join(','));
const notesReproduced = queue.every((segment) => segment.closedEvents.every((event) => {
  if (!event.notes) return true;
  const take = assistant.session.released.find((t) => t.streamId === event.streamId && t.takeSeq === event.takeSeq);
  return take !== undefined && JSON.stringify(take.notes) === JSON.stringify(event.notes);
}));
check('every segment carries the exact closed take notes for audition', notesReproduced);
const ensembleTriples = queue.filter((s) => s.kind === 'ensemble');
check('each ensemble segment merges exactly three piano declarations',
  ensembleTriples.every((s) => s.laneIds.length === 3 && s.markIds.length === 3));

console.log('4) coach listening gate and dispatch (one copy per ensemble order)');
const returnedId = queue[0].id;
const returnedSegment = assistant.coachReturn(returnedId, '合练齐奏抢拍，退回重练');
check('coach return records the segment state', returnedSegment.state === 'returned');
for (const segment of queue) {
  if (segment.id !== returnedId) assistant.coachApprove(segment.id, { listener: 'coach-1' });
}
const receipts = assistant.autoDispatch();
check('autoDispatch sends the 17 approved segments', receipts.length === 17, `${receipts.length}`);
check('returned segment is never auto-dispatched in this round',
  !receipts.some((r) => r.segmentId === returnedId));
check('every ensemble receipt is a single dispatch copy covering all lanes',
  receipts.filter((r) => r.kind === 'ensemble').every((r) => r.copies === 1 && r.laneIds.length === 3));
check('personal receipts are single-lane single copies',
  receipts.filter((r) => r.kind === 'personal').every((r) => r.copies === 1 && r.laneIds.length === 1));
const secondAuto = assistant.autoDispatch();
check('repeated autoDispatch is idempotent and sends nothing new', secondAuto.length === 0);
let blockedCode = null;
try {
  assistant.dispatchSegment(returnedId);
} catch (err) {
  blockedCode = err.code;
}
check('explicit dispatch of a returned item is blocked', blockedCode === 'ITEM_RETURNED_BLOCKED', blockedCode);

console.log('5) manual-return blacklist survives into a rebuilt assistant');
const ledgerPath = join(tmpdir(), `polyharness-practice-return-ledger-${process.pid}.json`);
writeFileSync(ledgerPath, JSON.stringify(assistant.exportState()));
const ledger = JSON.parse(readJson(ledgerPath, 'utf8'));
const rebuilt = new PracticeAssistant({
  lanes: fixture.session.lanes,
  expected: manifestExpected(),
  returnedIds: ledger.returnedIds,
});
replayFixture(rebuilt);
const rebuiltQueue = rebuilt.seal();
check('rebuilt queue still contains the returned slot as returned',
  rebuilt.segmentsById.get(returnedId)?.state === 'returned');
for (const segment of rebuiltQueue) rebuilt.coachApprove(segment.id);
const rebuiltReceipts = rebuilt.autoDispatch();
check('new round with persisted blacklist still skips the manually returned item',
  !rebuiltReceipts.some((r) => r.segmentId === returnedId));
check('new round dispatches the other 17 segments', rebuiltReceipts.length === 17, `${rebuiltReceipts.length}`);
unlinkSync(ledgerPath);

console.log('6) scale gate: 120,000 measures, first 20 reviewable under 1.4s');
const scaleMarks = generateScaleMarks({ totalMeasures: 120000, count: 48 });
const scaleCatalog = MeasureCatalog.generate(120000);
const scaleStart = performance.now();
const scaleRound = retrieveReviewRound({
  catalog: scaleCatalog,
  declarations: scaleMarks,
  limit: 20,
  laneOrder: new Map(fixture.session.lanes.map((lane, i) => [lane.streamId, i])),
});
const scaleMs = performance.now() - scaleStart;
check('scale first round yields 20 segments', scaleRound.segments.length === 20, `${scaleRound.segments.length}`);
check(`scale retrieval+build under 1400ms (measured ${Math.round(scaleMs)}ms)`, scaleMs < 1400, `${scaleMs.toFixed(1)}ms`);

console.log('\nCoach review list (confirmation order = closed score timeline):');
for (const segment of queue) {
  const tag = segment.kind === 'ensemble' ? '合练' : '个人';
  const lanes = segment.laneIds.map((id) => fixture.session.lanes.find((l) => l.streamId === id)?.name ?? id).join('/');
  const state = assistant.segmentsById.get(segment.id).state;
  console.log(
    `  #${String(segment.orderIndex + 1).padStart(2)}  m${String(segment.measure).padStart(2)}:b${segment.beat} ` +
      `[${tag}] ${lanes.padEnd(15)} marks=[${segment.markIds.join(',')}] -> ${state}`,
  );
}

console.log(`\n${passes.length} checks passed, ${failures.length} failed`);
if (failures.length !== 0) {
  console.error(`ACCEPTANCE FAIL: ${failures.join('; ')}`);
  process.exitCode = 1;
} else {
  console.log('ACCEPTANCE OK: 30 confirmed marks / 6 ensemble deduped / tentative excluded / gate + blacklist + perf verified');
}
