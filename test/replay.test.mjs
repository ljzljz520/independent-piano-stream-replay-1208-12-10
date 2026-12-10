import { test } from 'node:test';
import assert from 'node:assert/strict';

import { OverviewSession } from '../src/session.mjs';
import { ProtocolError } from '../src/protocol.mjs';
import { recording, eventsFor, expectedNotes, takesFor, steppingClock } from './helpers.mjs';

function replayOneLane(streamId) {
  const clock = steppingClock();
  const session = new OverviewSession({ lanes: [{ streamId }], clock });
  for (const event of eventsFor(streamId)) {
    session.ingest(streamId, Buffer.from(event.bytes, 'base64'));
    clock.step();
  }
  return { session, clock };
}

function replayAllLanes() {
  const clock = steppingClock();
  const session = new OverviewSession({ lanes: recording.streams.map((s) => ({ ...s })), clock });
  for (const event of recording.events) {
    session.ingest(event.streamId, Buffer.from(event.bytes, 'base64'));
    clock.step();
  }
  return { session, clock };
}

test('three interleaved lanes each release exactly their own recorded takes', () => {
  const { session } = replayAllLanes();
  assert.deepEqual(session.errors, []);
  for (const stream of recording.streams) {
    const released = session.released.filter((t) => t.streamId === stream.streamId);
    const expected = takesFor(stream.streamId);
    assert.equal(released.length, expected.length, `${stream.name}: take count`);
    for (const take of expected) {
      const actual = released.find((r) => r.takeId === take.takeId);
      assert.ok(actual, `${stream.name}: take ${take.takeId} released`);
      assert.deepEqual(actual.notes, take.notes, `${stream.name}: take ${take.takeId} notes`);
    }
  }
});

test('interleaved playback notes match each lane replayed on its own', () => {
  const interleaved = replayAllLanes().session;
  for (const stream of recording.streams) {
    const solo = replayOneLane(stream.streamId).session;
    const soloTakes = new Map(solo.takesFor(stream.streamId).map((t) => [t.takeId, t.notes]));
    assert.equal(soloTakes.size, takesFor(stream.streamId).length);
    const interTakes = interleaved.released.filter((t) => t.streamId === stream.streamId);
    assert.equal(interTakes.length, soloTakes.size);
    for (const take of interTakes) {
      assert.deepEqual(take.notes, soloTakes.get(take.takeId), `${stream.name}: take ${take.takeId}`);
    }
  }
});

test('a stale end tail from take N completes take N and never seals take N+1', () => {
  const { session } = replayAllLanes();
  const stale = recording.staleTail;
  for (const stream of recording.streams) {
    const released = session.released.filter((t) => t.streamId === stream.streamId);
    const bySeq = new Map(released.map((t) => [t.takeSeq, t]));
    // Take N+1 must be released with its own notes, not take N's.
    const newer = bySeq.get(stale.nextTakeSeq);
    assert.ok(newer, `${stream.name}: take ${stale.nextTakeSeq} must be released`);
    const truth = takesFor(stream.streamId).find((t) => t.takeSeq === stale.nextTakeSeq);
    assert.deepEqual(newer.notes, truth.notes, `${stream.name}: newer take must keep its own notes`);
    // The old take's late fragment is legitimate; it must complete take N with
    // take N's own notes rather than being stitched onto the newer take.
    const older = bySeq.get(stale.takeSeq);
    assert.ok(older, `${stream.name}: late fragment must complete take ${stale.takeSeq}`);
    const olderTruth = takesFor(stream.streamId).find((t) => t.takeSeq === stale.takeSeq);
    assert.deepEqual(older.notes, olderTruth.notes, `${stream.name}: old take must keep its own notes`);
    assert.notDeepEqual(older.notes, newer.notes, `${stream.name}: the two takes are distinct`);
  }
});

test('the newer take is not released by the stale fragment', () => {
  // Replay one lane only up to and including the stale fragment.  The old take
  // completes there; the newer take must still be held open.
  const streamId = recording.streams[0].streamId;
  const clock = steppingClock();
  const session = new OverviewSession({ lanes: [{ streamId }], clock });
  const events = eventsFor(streamId);
  const staleIndex = events.findLastIndex((e) => e.type === 'end' && isStaleEnd(e));
  assert.ok(staleIndex >= 0, 'fixture must place a stale end event');
  for (let i = 0; i <= staleIndex; i++) {
    session.ingest(streamId, Buffer.from(events[i].bytes, 'base64'));
    clock.step();
  }
  const bySeq = new Map(session.released.map((t) => [t.takeSeq, t]));
  assert.ok(bySeq.has(recording.staleTail.takeSeq), 'stale fragment completes its own older take');
  assert.equal(bySeq.has(recording.staleTail.nextTakeSeq), false, 'newer take stays open');
  for (let i = staleIndex + 1; i < events.length; i++) {
    session.ingest(streamId, Buffer.from(events[i].bytes, 'base64'));
    clock.step();
  }
  assert.ok(
    session.released.some((t) => t.takeSeq === recording.staleTail.nextTakeSeq),
    'newer take releases once its own fragment arrives',
  );
});

// The stale end is the last end event carrying the older take's sequence: the
// withheld fragment that trails after the newer take has started.
function isStaleEnd(event) {
  const buf = Buffer.from(event.bytes, 'base64');
  return buf.readUInt32LE(12) === recording.staleTail.takeSeq;
}

test('no lane waits on another: a slow lane does not delay fast releases', () => {
  const lanes = recording.streams.map((s) => ({ streamId: s.streamId }));
  const clock = steppingClock();
  const session = new OverviewSession({ lanes, clock });
  const firstLane = recording.streams[0].streamId;
  // Feed lane 0 fully; lanes 1 and 2 get nothing.
  for (const event of eventsFor(firstLane)) {
    session.ingest(firstLane, Buffer.from(event.bytes, 'base64'));
    clock.step();
  }
  assert.ok(session.released.length > 0, 'lane 0 must release while others are starved');
  assert.ok(session.released.every((t) => t.streamId === firstLane));
});

test('released take exposes a ready timestamp at or after data completion', () => {
  const { session } = replayAllLanes();
  for (const take of session.released) {
    assert.ok(take.readyAt >= take.dataCompleteAt, 'readyAt cannot precede data completion');
  }
});

test('splitting the same events into arbitrary byte chunks yields identical notes', () => {
  const clock = steppingClock();
  const session = new OverviewSession({
    lanes: recording.streams.map((s) => ({ streamId: s.streamId })),
    clock,
  });
  // Concatenate each lane's frames into one buffer per lane, then feed 3-byte
  // chunks (smaller than a header) to exercise the incremental decoder.
  const byLane = new Map(recording.streams.map((s) => [s.streamId, []]));
  for (const event of recording.events) byLane.get(event.streamId).push(Buffer.from(event.bytes, 'base64'));
  for (const [streamId, buffers] of byLane) {
    const combined = Buffer.concat(buffers);
    for (let off = 0; off < combined.length; off += 3) {
      session.ingest(streamId, combined.subarray(off, off + 3));
      clock.step();
    }
  }
  assert.deepEqual(session.errors, []);
  for (const stream of recording.streams) {
    const released = session.released.filter((t) => t.streamId === stream.streamId);
    assert.equal(released.length, takesFor(stream.streamId).length);
    for (const take of takesFor(stream.streamId)) {
      const actual = released.find((r) => r.takeId === take.takeId);
      assert.ok(actual, `${stream.name}: take ${take.takeId} released across chunk splits`);
      assert.deepEqual(actual.notes, take.notes, `${stream.name}: take ${take.takeId} notes`);
    }
  }
});

test('a foreign frame on a lane is rejected rather than crossing lanes', () => {
  const clock = steppingClock();
  const [a, b] = recording.streams;
  const session = new OverviewSession({ lanes: [{ streamId: a.streamId }], clock });
  const foreign = eventsFor(b.streamId)[0];
  session.ingest(a.streamId, Buffer.from(foreign.bytes, 'base64'));
  assert.equal(session.errors.length, 1);
  assert.ok(session.errors[0] instanceof ProtocolError);
  assert.equal(session.released.length, 0);
});

test('tampered body is rejected by the end token hash', () => {
  const streamId = recording.streams[0].streamId;
  const events = eventsFor(streamId);
  const dataEvent = events.find((e) => e.type === 'data');
  const tampered = Buffer.from(dataEvent.bytes, 'base64');
  tampered[tampered.length - 1] ^= 0xff;
  const clock = steppingClock();
  const session = new OverviewSession({ lanes: [{ streamId }], clock });
  for (const event of events) {
    const bytes = event === dataEvent ? tampered : Buffer.from(event.bytes, 'base64');
    session.ingest(streamId, bytes);
    clock.step();
  }
  assert.ok(session.errors.some((e) => e.code === 'TOKEN_MISMATCH'), 'tamper must be caught');
  assert.ok(
    session.released.every((t) => t.takeId !== 0x9000),
    'tampered take must not be released',
  );
});
