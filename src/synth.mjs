// Synthetic take generation shared by the recorded fixture and the benchmark.
// Pure functions of a seeded PRNG, so both build the same music from a seed.

import {
  END_FRAGMENT_COUNT,
  FRAME_DATA,
  FRAME_END,
  FRAME_START,
  createBodyHasher,
  encodeFrame,
  encodeNotes,
  makeTakeToken,
} from './protocol.mjs';

export const STREAMS = Object.freeze([
  { streamId: 0x11, name: 'piano' },
  { streamId: 0x22, name: 'cello' },
  { streamId: 0x33, name: 'flute' },
]);

export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function shuffle(arr, rand) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

const NOTE_RANGE = new Map([
  [0x11, [3, 7]],
  [0x22, [2, 5]],
  [0x33, [4, 9]],
]);
const VEL_RANGE = new Map([
  [0x11, [40, 110]],
  [0x22, [50, 120]],
  [0x33, [60, 127]],
]);

export function makeNotes(rand, streamId) {
  const [lo, hi] = NOTE_RANGE.get(streamId);
  const count = lo + Math.floor(rand() * (hi - lo + 1));
  const [vlo, vhi] = VEL_RANGE.get(streamId);
  const notes = [];
  let tick = Math.floor(rand() * 40);
  for (let i = 0; i < count; i++) {
    if (i !== 0) tick += 5 + Math.floor(rand() * 60);
    notes.push({
      pitch: 36 + Math.floor(rand() * 48),
      velocity: vlo + Math.floor(rand() * (vhi - vlo + 1)),
      startTick: tick,
      durationTicks: 10 + Math.floor(rand() * 180),
    });
  }
  return notes;
}

// Frame cuts need not align to 6-byte note records.  Every frame gets at least
// one byte so a data frame's declared payload is never empty.
function splitBody(body, totalFrames, rand) {
  if (body.length < totalFrames) {
    throw new Error(`cannot split ${body.length} bytes into ${totalFrames} non-empty frames`);
  }
  const sizes = [];
  let remaining = body.length;
  for (let i = 0; i < totalFrames - 1; i++) {
    const framesLeft = totalFrames - i;
    const max = remaining - (framesLeft - 1);
    const size = max <= 1 ? 1 : 1 + Math.floor(rand() * max);
    sizes.push(size);
    remaining -= size;
  }
  sizes.push(remaining);
  const parts = [];
  let offset = 0;
  for (const size of sizes) {
    parts.push(body.subarray(offset, offset + size));
    offset += size;
  }
  return parts;
}

export function makeTake(streamId, takeSeq, takeId, rand, { notes, totalFrames } = {}) {
  const drawnNotes = notes ?? makeNotes(rand, streamId);
  const body = encodeNotes(drawnNotes);
  const frameCount = totalFrames ?? 2 + Math.floor(rand() * 3);
  const parts = splitBody(body, frameCount, rand);
  const hasher = createBodyHasher();
  for (let i = 0; i < parts.length; i++) hasher.add(i, parts[i]);
  const token = makeTakeToken(hasher.digest(), frameCount, drawnNotes.length);
  return {
    streamId,
    takeId,
    takeSeq,
    notes: drawnNotes,
    totalFrames: frameCount,
    noteCount: drawnNotes.length,
    bodyBytes: body.length,
    parts,
    tokenSlices: [0, 1, 2].map((i) => token.readUInt32LE(i * 4)),
  };
}

export function encodeStart(take) {
  return encodeFrame({
    type: FRAME_START,
    streamId: take.streamId,
    takeId: take.takeId,
    takeSeq: take.takeSeq,
    totalFrames: take.totalFrames,
    noteCount: take.noteCount,
    expectedBytes: take.bodyBytes,
  });
}

export function encodeData(take, frameSeq) {
  return encodeFrame({
    type: FRAME_DATA,
    streamId: take.streamId,
    takeId: take.takeId,
    takeSeq: take.takeSeq,
    frameSeq,
    payload: take.parts[frameSeq],
  });
}

export function encodeEnd(take, fragmentIndex) {
  return encodeFrame({
    type: FRAME_END,
    streamId: take.streamId,
    takeId: take.takeId,
    takeSeq: take.takeSeq,
    fragmentIndex,
    fragmentCount: END_FRAGMENT_COUNT,
    tokenSlice: take.tokenSlices[fragmentIndex],
  });
}

// { events, withheld } where start goes first, then data+end shuffled, and the
// last end event is optionally lifted out for delayed delivery.
export function takeEvents(take, rand, { withholdEndFragment = false } = {}) {
  const { streamId } = take;
  const events = [
    { streamId, type: 'start', bytes: encodeStart(take).toString('base64') },
  ];
  const body = [];
  for (let i = 0; i < take.totalFrames; i++) {
    body.push({ streamId, type: 'data', frameSeq: i, bytes: encodeData(take, i).toString('base64') });
  }
  for (let i = 0; i < END_FRAGMENT_COUNT; i++) {
    body.push({
      streamId,
      type: 'end',
      fragmentIndex: i,
      bytes: encodeEnd(take, i).toString('base64'),
    });
  }
  shuffle(body, rand);
  let withheld = null;
  if (withholdEndFragment) {
    for (let i = body.length - 1; i >= 0; i--) {
      if (body[i].type === 'end') {
        withheld = body.splice(i, 1)[0];
        break;
      }
    }
  }
  events.push(...body);
  return { events, withheld };
}
