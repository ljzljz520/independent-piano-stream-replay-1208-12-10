import { test } from 'node:test';
import assert from 'node:assert/strict';

import { LaneAssembler } from '../src/lane.mjs';
import { OverviewSession } from '../src/session.mjs';
import {
  END_FRAGMENT_COUNT,
  encodeFrame,
  encodeNotes,
  createBodyHasher,
  makeTakeToken,
} from '../src/protocol.mjs';

// Build a take's frames by hand so tests can reorder them precisely.
function buildTake({ streamId, takeSeq, takeId, notes, frames = 3 }) {
  const body = encodeNotes(notes);
  const per = Math.ceil(body.length / frames);
  const parts = [];
  for (let i = 0; i < frames; i++) parts.push(body.subarray(i * per, Math.min(body.length, (i + 1) * per)));
  // Drop empty tails if note body is short.
  const realParts = parts.filter((p) => p.length > 0);
  const hasher = createBodyHasher();
  realParts.forEach((p, i) => hasher.add(i, p));
  const token = makeTakeToken(hasher.digest(), realParts.length, notes.length);
  const slices = [0, 1, 2].map((i) => token.readUInt32LE(i * 4));
  const header = { streamId, takeId, takeSeq };
  return {
    start: encodeFrame({
      ...header,
      type: 1,
      totalFrames: realParts.length,
      noteCount: notes.length,
      expectedBytes: body.length,
    }),
    data: realParts.map((p, i) => encodeFrame({ ...header, type: 2, frameSeq: i, payload: p })),
    end: slices.map((s, i) => encodeFrame({ ...header, type: 3, fragmentIndex: i, fragmentCount: END_FRAGMENT_COUNT, tokenSlice: s })),
    notes,
    takeSeq,
    takeId,
  };
}

const NOTE_SETS = {
  a: [
    { pitch: 60, velocity: 90, startTick: 0, durationTicks: 100 },
    { pitch: 64, velocity: 80, startTick: 120, durationTicks: 90 },
    { pitch: 67, velocity: 70, startTick: 240, durationTicks: 80 },
  ],
  b: [
    { pitch: 48, velocity: 100, startTick: 0, durationTicks: 200 },
    { pitch: 52, velocity: 110, startTick: 300, durationTicks: 150 },
  ],
  c: [{ pitch: 72, velocity: 127, startTick: 5, durationTicks: 40 }],
};

function lane() {
  return new LaneAssembler(0x11, () => 0);
}

function feed(lane, buffers) {
  const out = [];
  for (const buf of buffers) out.push(...lane.feed(buf));
  return out;
}

test('data frames arriving before their start frame are held, then assembled', () => {
  const t = buildTake({ streamId: 0x11, takeSeq: 0, takeId: 1, notes: NOTE_SETS.a });
  const la = lane();
  // All data first, no start.
  assert.deepEqual(feed(la, t.data), []);
  // Start arrives; nothing released yet because fragment 2 is still missing.
  assert.deepEqual(feed(la, [t.start, t.end[0], t.end[1]]), []);
  const released = feed(la, [t.end[2]]);
  assert.equal(released.length, 1);
  assert.deepEqual(released[0].notes, NOTE_SETS.a);
});

test('a stale end fragment never closes a newer take that is missing data', () => {
  const older = buildTake({ streamId: 0x11, takeSeq: 0, takeId: 1, notes: NOTE_SETS.a });
  const newer = buildTake({ streamId: 0x11, takeSeq: 1, takeId: 2, notes: NOTE_SETS.b });
  const la = lane();
  // Older take delivers all but its last end fragment.
  feed(la, [older.start, ...older.data, older.end[0], older.end[1]]);
  // Newer take starts and delivers half its data plus 2 of 3 fragments.
  const half = Math.floor(newer.data.length / 2);
  feed(la, [newer.start, ...newer.data.slice(0, half), newer.end[0], newer.end[1]]);
  // The older take's final fragment arrives now.
  const out = feed(la, [older.end[2]]);
  // Only the older take may complete; the newer one must remain open.
  assert.deepEqual(out.map((t) => t.takeId), [older.takeId]);
  assert.deepEqual(out[0].notes, NOTE_SETS.a);
  // Newer take still needs its remaining data and its own final fragment.
  assert.deepEqual(feed(la, [newer.end[2]]), []);
  const rest = feed(la, newer.data.slice(half));
  assert.equal(rest.length, 1);
  assert.equal(rest[0].takeId, newer.takeId);
  assert.deepEqual(rest[0].notes, NOTE_SETS.b);
});

test('out-of-order end fragments across two live takes do not cross-contaminate', () => {
  const a = buildTake({ streamId: 0x11, takeSeq: 0, takeId: 10, notes: NOTE_SETS.a });
  const b = buildTake({ streamId: 0x11, takeSeq: 1, takeId: 11, notes: NOTE_SETS.b });
  const la = lane();
  feed(la, [a.start, ...a.data, b.start, ...b.data]);
  // Interleave end fragments of both takes.
  const out = feed(la, [a.end[0], b.end[0], a.end[1], b.end[1], b.end[2], a.end[2]]);
  assert.deepEqual(out.map((t) => t.takeId).sort((x, y) => x - y), [10, 11]);
  assert.deepEqual(out.find((t) => t.takeId === 10).notes, NOTE_SETS.a);
  assert.deepEqual(out.find((t) => t.takeId === 11).notes, NOTE_SETS.b);
});

test('duplicate data frame on a lane is reported, not silently accepted', () => {
  const t = buildTake({ streamId: 0x11, takeSeq: 0, takeId: 1, notes: NOTE_SETS.a });
  const la = lane();
  feed(la, [t.start, t.data[0]]);
  feed(la, [t.data[0]]);
  assert.ok(la.errors.some((e) => e.code === 'DUPLICATE_FRAME'));
});

test('note body must match the declared note count', () => {
  const t = buildTake({ streamId: 0x11, takeSeq: 0, takeId: 1, notes: NOTE_SETS.a });
  // Corrupt the start's note count so the decoded body size disagrees.
  const badStart = Buffer.from(t.start);
  badStart.writeUInt16LE(NOTE_SETS.a.length + 1, 18);
  const la = lane();
  feed(la, [badStart, ...t.data, ...t.end]);
  // Token carries the true count, so it is rejected at the count check.
  assert.ok(la.errors.length > 0);
  assert.equal(la.released, 0);
});

test('session releases a lane without waiting for other lanes to finish', () => {
  const a = buildTake({ streamId: 0x11, takeSeq: 0, takeId: 1, notes: NOTE_SETS.a });
  const b = buildTake({ streamId: 0x22, takeSeq: 0, takeId: 2, notes: NOTE_SETS.b });
  const session = new OverviewSession({ lanes: [{ streamId: 0x11 }, { streamId: 0x22 }] });
  for (const buf of [b.start, ...b.data, ...b.end]) session.ingest(0x22, buf);
  // Lane 0x22 is complete; lane 0x11 has not sent a byte.
  assert.equal(session.released.length, 1);
  assert.equal(session.released[0].streamId, 0x22);
  for (const buf of [a.start, ...a.data, ...a.end]) session.ingest(0x11, buf);
  assert.equal(session.released.length, 2);
  assert.deepEqual(session.takesFor(0x11)[0].notes, NOTE_SETS.a);
});

test('take with three fragments delivered one per chunk is released only on the third', () => {
  const t = buildTake({ streamId: 0x11, takeSeq: 0, takeId: 1, notes: NOTE_SETS.c });
  const la = lane();
  feed(la, [t.start, ...t.data]);
  assert.equal(feed(la, [t.end[0]]).length, 0);
  assert.equal(feed(la, [t.end[1]]).length, 0);
  assert.equal(feed(la, [t.end[2]]).length, 1);
});
