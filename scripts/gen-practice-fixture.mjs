// Builds the practice-coach acceptance fixture.
//
// The closed-score backbone is the canonical recorded session from
// gen-fixture.mjs (three pianos/instruments, nine released takes with the
// stale-tail trap).  On top of it the acceptance data embeds:
//
//   30 confirmed wrong-beat declarations ("已标错拍"):
//     - 6 all-hands slots (E1..E6), each declared once per lane => 18 wire
//       records at the same (measure, beat); grouping collapses each triple to
//       ONE ensemble practice order;
//     - 12 solo marks (P1..P12), one per lane at distinct slots => 12 personal
//       segments;
//   => 18 review segments total (6 ensemble + 12 personal), and the six
//      ensemble segments must each be dispatched as a single copy.
//   4 tentative declarations (T1..T4, "临时错拍") that must never reach the
//   review queue or the dispatch ledger.  T1 sits on E1's exact coordinate to
//   prove an unconfirmed mark cannot piggy-back on a confirmed ensemble slot.
//
// Every declaration is also encoded as a FRAME_MARK byte frame so the streaming
// acceptance test can cut declaration and closed-tail bytes one position at a
// time and interleave them by piano.
//
// Usage: node scripts/gen-practice-fixture.mjs

import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { buildRecording } from './gen-fixture.mjs';
import { STREAMS } from '../src/synth.mjs';
import { encodeMarkFrame } from '../src/protocol.mjs';
import { groupConfirmedMarks, materializeSegments } from '../src/practice.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, '..', 'fixtures', 'practice-acceptance.json');

const CONFIRMED = 1;
const TENTATIVE = 2;

const collectivePlan = [
  { slot: 'E1', measure: 2, beat: 0, anchorSeq: 0 },
  { slot: 'E2', measure: 7, beat: 2, anchorSeq: 1 },
  { slot: 'E3', measure: 13, beat: 1, anchorSeq: 2 },
  { slot: 'E4', measure: 21, beat: 3, anchorSeq: 0 },
  { slot: 'E5', measure: 33, beat: 0, anchorSeq: 1 },
  { slot: 'E6', measure: 47, beat: 2, anchorSeq: 2 },
];

const personalPlan = [
  { slot: 'P1', streamId: 0x11, measure: 3, beat: 1, takeSeq: 0 },
  { slot: 'P2', streamId: 0x11, measure: 9, beat: 0, takeSeq: 1 },
  { slot: 'P3', streamId: 0x11, measure: 16, beat: 2, takeSeq: 2 },
  { slot: 'P4', streamId: 0x11, measure: 24, beat: 1, takeSeq: 0 },
  { slot: 'P5', streamId: 0x11, measure: 38, beat: 3, takeSeq: 1 },
  { slot: 'P6', streamId: 0x11, measure: 55, beat: 0, takeSeq: 2 },
  { slot: 'P7', streamId: 0x22, measure: 5, beat: 3, takeSeq: 1 },
  { slot: 'P8', streamId: 0x22, measure: 18, beat: 0, takeSeq: 2 },
  { slot: 'P9', streamId: 0x22, measure: 42, beat: 1, takeSeq: 0 },
  { slot: 'P10', streamId: 0x33, measure: 11, beat: 2, takeSeq: 2 },
  { slot: 'P11', streamId: 0x33, measure: 29, beat: 1, takeSeq: 0 },
  { slot: 'P12', streamId: 0x33, measure: 58, beat: 3, takeSeq: 1 },
];

const tentativePlan = [
  { markId: 101, slot: 'T1', streamId: 0x11, measure: 2, beat: 0, takeSeq: 0, note: '临时错拍，与 E1 同坐标但教练尚未拍板' },
  { markId: 102, slot: 'T2', streamId: 0x22, measure: 60, beat: 0, takeSeq: 1, note: '临时错拍' },
  { markId: 103, slot: 'T3', streamId: 0x33, measure: 61, beat: 2, takeSeq: 2, note: '临时错拍' },
  { markId: 104, slot: 'T4', streamId: 0x11, measure: 62, beat: 1, takeSeq: 1, note: '临时错拍' },
];

export function buildPracticeAcceptance() {
  const recording = buildRecording(0x5eed);
  const takeIdByKey = new Map(
    recording.takes.map((take) => [`${take.streamId}:${take.takeSeq}`, take.takeId]),
  );
  const laneNameById = new Map(STREAMS.map((lane) => [lane.streamId, lane.name]));

  const declarations = [];
  let nextMarkId = 1;
  const addDeclaration = (plan, status, extra = {}) => {
    const markId = extra.markId ?? nextMarkId++;
    const takeId = takeIdByKey.get(`${plan.streamId}:${plan.takeSeq}`);
    if (takeId === undefined) {
      throw new Error(`no closed take for lane ${plan.streamId} seq ${plan.takeSeq}`);
    }
    const record = {
      markId,
      streamId: plan.streamId,
      lane: laneNameById.get(plan.streamId),
      takeId,
      takeSeq: plan.takeSeq,
      measure: plan.measure,
      beat: plan.beat,
      status: status === CONFIRMED ? 'confirmed' : 'tentative',
      statusCode: status,
      slot: plan.slot,
      ...extra,
    };
    declarations.push(record);
    return record;
  };

  for (const group of collectivePlan) {
    STREAMS.forEach((lane, laneIndex) => {
      addDeclaration(
        {
          slot: `${group.slot}/${lane.name}`,
          streamId: lane.streamId,
          measure: group.measure,
          beat: group.beat,
          takeSeq: (group.anchorSeq + laneIndex) % 3,
        },
        CONFIRMED,
        { collectiveSlot: group.slot, collective: true },
      );
    });
  }
  for (const plan of personalPlan) {
    addDeclaration(plan, CONFIRMED, { collective: false });
  }
  for (const plan of tentativePlan) {
    addDeclaration(plan, TENTATIVE);
  }

  const markEvents = declarations.map((decl) => {
    const frame = {
      markId: decl.markId,
      streamId: decl.streamId,
      takeId: decl.takeId,
      takeSeq: decl.takeSeq,
      measure: decl.measure,
      beat: decl.beat,
      status: decl.statusCode,
    };
    return {
      markId: decl.markId,
      streamId: decl.streamId,
      type: 'mark',
      slot: decl.slot,
      bytes: encodeMarkFrame(frame).toString('base64'),
    };
  });

  // Expected coach queue, computed with the production grouping/ordering so the
  // manifest and the implementation cannot drift apart.  The test suite keeps
  // an independent hard-coded order check.
  const laneOrder = new Map(STREAMS.map((lane, index) => [lane.streamId, index]));
  const wireShaped = declarations.map((d) => ({ ...d, status: d.statusCode }));
  const groups = groupConfirmedMarks(wireShaped);
  const { segments } = materializeSegments(groups, {
    laneOrder,
    resolveAnchor: () => ({ takeId: 0, takeSeq: 0, noteCount: 0 }),
  });
  const expectedOrder = segments.map((segment) => ({
    id: segment.id,
    slotKey: segment.slotKey,
    measure: segment.measure,
    beat: segment.beat,
    kind: segment.kind,
    laneIds: segment.laneIds,
    markIds: segment.markIds,
  }));

  const confirmedRecords = declarations.filter((d) => d.statusCode === CONFIRMED);
  const fixture = {
    format: 'polyharness-practice-acceptance/v1',
    sourceRecordingSeed: recording.seed,
    session: {
      id: 'practice-acceptance-30',
      lanes: STREAMS.map((s) => ({ ...s })),
      score: { measures: 64, beatsPerMeasure: 4, ticksPerBeat: 480 },
    },
    manifest: {
      closedTakes: recording.takes.length,
      protocolEvents: recording.events.length,
      markFrames: markEvents.length,
      confirmedMarks: confirmedRecords.length,
      tentativeMarks: declarations.length - confirmedRecords.length,
      collectiveSlots: collectivePlan.length,
      collectiveDeclarationRecords: collectivePlan.length * STREAMS.length,
      personalMarks: personalPlan.length,
      expectedSegments: expectedOrder.length,
      expectedEnsembleSegments: expectedOrder.filter((s) => s.kind === 'ensemble').length,
      expectedPersonalSegments: expectedOrder.filter((s) => s.kind === 'personal').length,
      // One dispatch order per grouped segment; ensemble orders are single copies.
      expectedDispatchOrders: expectedOrder.length,
    },
    declarations,
    markEvents,
    expected: { order: expectedOrder },
    recording,
  };
  return fixture;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const fixture = buildPracticeAcceptance();
  writeFileSync(OUT, JSON.stringify(fixture, null, 2) + '\n');
  console.log(
    `wrote ${OUT}: ${fixture.declarations.length} declarations ` +
      `(${fixture.manifest.confirmedMarks} confirmed / ${fixture.manifest.tentativeMarks} tentative), ` +
      `${fixture.manifest.expectedSegments} segments ` +
      `(${fixture.manifest.expectedEnsembleSegments} ensemble + ${fixture.manifest.expectedPersonalSegments} personal)`,
  );
}
