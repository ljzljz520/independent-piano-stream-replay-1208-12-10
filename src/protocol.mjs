// Wire format for the per-instrument take streams.
//
// Every frame is a fixed 24-byte header plus an optional payload:
//
//   off  size  field
//   0    1     magic (0x50)
//   1    1     version (1)
//   2    1     type (1=start, 2=data, 3=end-fragment)
//   3    1     flags (0)
//   4    4     streamId   (little endian)
//   8    4     takeId
//   12   4     takeSeq
//   16   2     a          (data: frameSeq, start: totalFrames, end: fragmentIndex)
//   18   2     b          (start: noteCount, end: fragmentCount)
//   20   4     c          (data: payloadLength, start: bodyBytes, end: tokenSlice)
//
// The end token is 12 bytes (bodyHashA u32, bodyHashB u32, totalFrames u16,
// noteCount u16), delivered as three independent 4-byte fragments.  A take is
// only released once every data frame, all three end fragments, and the token
// check agree.

export const FRAME_MAGIC = 0x50;
export const FRAME_VERSION = 1;
export const FRAME_HEADER_BYTES = 24;

export const FRAME_START = 1;
export const FRAME_DATA = 2;
export const FRAME_END = 3;

export const END_FRAGMENT_COUNT = 3;
export const NOTE_BYTES = 6;
export const TOKEN_BYTES = 12;

export class ProtocolError extends Error {
  constructor(message, code = 'PROTOCOL') {
    super(message);
    this.name = 'ProtocolError';
    this.code = code;
  }
}

export function rotl32(value, shift) {
  const s = shift & 31;
  return ((value << s) | (value >>> ((32 - s) & 31))) >>> 0;
}

function fnv1a(bytes) {
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i];
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

// Order-independent accumulator over (frameSeq, payload) pairs so frames may
// arrive in any order.  Position sensitivity keeps swapped payloads visible.
export function createBodyHasher() {
  let a = 0x811c9dc5;
  let b = 0x9e3779b9;
  let frames = 0;
  let bytes = 0;
  return {
    add(frameSeq, payload) {
      const h = fnv1a(payload);
      const seq = frameSeq >>> 0;
      a = (a + rotl32(h, seq)) >>> 0;
      b = (b + Math.imul(rotl32(h, (seq * 7) >>> 0) ^ (seq + 1), 0x85ebca6b)) >>> 0;
      frames++;
      bytes += payload.length;
    },
    digest() {
      return { a, b, frames, bytes };
    },
  };
}

export function makeTakeToken(hasherDigest, totalFrames, noteCount) {
  const token = Buffer.allocUnsafe(TOKEN_BYTES);
  token.writeUInt32LE(hasherDigest.a >>> 0, 0);
  token.writeUInt32LE(hasherDigest.b >>> 0, 4);
  token.writeUInt16LE(totalFrames, 8);
  token.writeUInt16LE(noteCount, 10);
  return token;
}

export function encodeFrame(frame) {
  const type = frame.type;
  const payload = frame.payload === undefined ? EMPTY : frame.payload;
  const isData = type === FRAME_DATA;
  if (!isData && payload.length !== 0) {
    throw new ProtocolError('only data frames carry a payload', 'BAD_PAYLOAD');
  }
  const buf = Buffer.allocUnsafe(FRAME_HEADER_BYTES + (isData ? payload.length : 0));
  buf[0] = FRAME_MAGIC;
  buf[1] = FRAME_VERSION;
  buf[2] = type;
  buf[3] = 0;
  buf.writeUInt32LE(frame.streamId >>> 0, 4);
  buf.writeUInt32LE(frame.takeId >>> 0, 8);
  buf.writeUInt32LE(frame.takeSeq >>> 0, 12);
  switch (type) {
    case FRAME_START:
      buf.writeUInt16LE(frame.totalFrames, 16);
      buf.writeUInt16LE(frame.noteCount, 18);
      buf.writeUInt32LE(frame.expectedBytes, 20);
      break;
    case FRAME_DATA:
      buf.writeUInt16LE(frame.frameSeq, 16);
      buf.writeUInt16LE(0, 18);
      buf.writeUInt32LE(payload.length, 20);
      payload.copy(buf, FRAME_HEADER_BYTES);
      break;
    case FRAME_END:
      buf.writeUInt16LE(frame.fragmentIndex, 16);
      buf.writeUInt16LE(frame.fragmentCount, 18);
      buf.writeUInt32LE(frame.tokenSlice >>> 0, 20);
      break;
    default:
      throw new ProtocolError(`unknown frame type ${type}`, 'BAD_TYPE');
  }
  return buf;
}

const EMPTY = Buffer.alloc(0);

export function decodeFrameAt(buf, offset) {
  if (buf.length - offset < FRAME_HEADER_BYTES) {
    throw new ProtocolError('frame header truncated', 'TRUNCATED');
  }
  if (buf[offset] !== FRAME_MAGIC) {
    throw new ProtocolError('bad frame magic', 'BAD_MAGIC');
  }
  if (buf[offset + 1] !== FRAME_VERSION) {
    throw new ProtocolError(`unsupported frame version ${buf[offset + 1]}`, 'BAD_VERSION');
  }
  const type = buf[offset + 2];
  const streamId = buf.readUInt32LE(offset + 4);
  const takeId = buf.readUInt32LE(offset + 8);
  const takeSeq = buf.readUInt32LE(offset + 12);
  const a = buf.readUInt16LE(offset + 16);
  const b = buf.readUInt16LE(offset + 18);
  const c = buf.readUInt32LE(offset + 20);
  switch (type) {
    case FRAME_START:
      return {
        type,
        streamId,
        takeId,
        takeSeq,
        totalFrames: a,
        noteCount: b,
        expectedBytes: c,
        bytes: FRAME_HEADER_BYTES,
      };
    case FRAME_DATA: {
      if (c === 0 || buf.length - offset < FRAME_HEADER_BYTES + c) {
        throw new ProtocolError('data frame truncated', 'TRUNCATED');
      }
      return {
        type,
        streamId,
        takeId,
        takeSeq,
        frameSeq: a,
        payload: buf.subarray(offset + FRAME_HEADER_BYTES, offset + FRAME_HEADER_BYTES + c),
        bytes: FRAME_HEADER_BYTES + c,
      };
    }
    case FRAME_END:
      return {
        type,
        streamId,
        takeId,
        takeSeq,
        fragmentIndex: a,
        fragmentCount: b,
        tokenSlice: c >>> 0,
        bytes: FRAME_HEADER_BYTES,
      };
    default:
      throw new ProtocolError(`unknown frame type ${type}`, 'BAD_TYPE');
  }
}

// Incremental decoder for one instrument's byte stream.  Frames may be split
// arbitrarily across chunks; a chunk may also hold several frames.
export class FrameDecoder {
  constructor() {
    this.pending = null;
  }

  feed(chunk) {
    let buf = this.pending === null ? chunk : Buffer.concat([this.pending, chunk]);
    let offset = 0;
    const frames = [];
    while (buf.length - offset >= FRAME_HEADER_BYTES) {
      if (buf[offset] !== FRAME_MAGIC) {
        throw new ProtocolError('bad frame magic', 'BAD_MAGIC');
      }
      if (buf[offset + 1] !== FRAME_VERSION) {
        throw new ProtocolError(`unsupported frame version ${buf[offset + 1]}`, 'BAD_VERSION');
      }
      const type = buf[offset + 2];
      let frameBytes;
      if (type === FRAME_DATA) {
        if (buf.length - offset < FRAME_HEADER_BYTES) break;
        frameBytes = FRAME_HEADER_BYTES + buf.readUInt32LE(offset + 20);
      } else {
        frameBytes = FRAME_HEADER_BYTES;
      }
      if (buf.length - offset < frameBytes) break;
      frames.push(decodeFrameAt(buf, offset));
      offset += frameBytes;
    }
    if (offset === buf.length) {
      this.pending = null;
    } else {
      this.pending = Buffer.from(buf.subarray(offset));
    }
    return frames;
  }

  get bufferedBytes() {
    return this.pending === null ? 0 : this.pending.length;
  }
}

// Notes are serialised as 6-byte records: pitch u8, velocity u8,
// startDelta u16, durationTicks u16.  Records deliberately do not line up with
// frame boundaries; the decoder only ever sees the reassembled take body.
export function encodeNotes(notes) {
  const buf = Buffer.allocUnsafe(notes.length * NOTE_BYTES);
  let tick = 0;
  for (let i = 0; i < notes.length; i++) {
    const note = notes[i];
    const start = note.startTick;
    const delta = start - tick;
    if (delta < 0 || delta > 0xffff) {
      throw new ProtocolError('note startTick must be non-decreasing', 'BAD_NOTE');
    }
    if (note.pitch < 0 || note.pitch > 127 || note.velocity < 0 || note.velocity > 127) {
      throw new ProtocolError('note pitch/velocity out of range', 'BAD_NOTE');
    }
    if (note.durationTicks < 0 || note.durationTicks > 0xffff) {
      throw new ProtocolError('note duration out of range', 'BAD_NOTE');
    }
    buf[i * NOTE_BYTES] = note.pitch;
    buf[i * NOTE_BYTES + 1] = note.velocity;
    buf.writeUInt16LE(delta, i * NOTE_BYTES + 2);
    buf.writeUInt16LE(note.durationTicks, i * NOTE_BYTES + 4);
    tick = start;
  }
  return buf;
}

export function decodeNotes(body, noteCount) {
  if (body.length !== noteCount * NOTE_BYTES) {
    throw new ProtocolError(
      `note body is ${body.length} bytes, expected ${noteCount * NOTE_BYTES}`,
      'BAD_BODY_LENGTH',
    );
  }
  const notes = new Array(noteCount);
  let tick = 0;
  for (let i = 0; i < noteCount; i++) {
    const off = i * NOTE_BYTES;
    const delta = body.readUInt16LE(off + 2);
    tick += delta;
    notes[i] = {
      pitch: body[off],
      velocity: body[off + 1],
      startTick: tick,
      durationTicks: body.readUInt16LE(off + 4),
    };
  }
  return notes;
}

export function notesHash(notes) {
  let h = 0x811c9dc5;
  for (let i = 0; i < notes.length; i++) {
    const n = notes[i];
    h ^= n.pitch;
    h = Math.imul(h, 0x01000193);
    h ^= n.velocity;
    h = Math.imul(h, 0x01000193);
    h ^= n.startTick & 0xffff;
    h = Math.imul(h, 0x01000193);
    h ^= n.durationTicks & 0xffff;
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}
