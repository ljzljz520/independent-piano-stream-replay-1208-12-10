// Per-instrument take assembly.
//
// One LaneAssembler owns exactly one instrument's stream.  Lanes never wait on
// each other: whichever lane has all of its data plus its complete end token is
// released immediately.
//
// Takes on a lane are assembled by takeSeq, not by "the take I am currently
// working on".  Frames from different takes may overlap on the wire: a take's
// end token can be split into fragments and an old fragment can trail in after
// the *next* take has already started.  Because every fragment is routed by its
// own takeSeq, a late fragment can only ever complete its own take.  It can
// never finalise a newer take, which is the whole point of keying by sequence
// rather than by arrival order.
//
// Frames may also be shuffled within a take (data frames out of order, end
// fragments split), and data may even arrive before its start frame.  Payloads
// are kept by frameSeq and the body is laid out in sequence order at release.

import {
  END_FRAGMENT_COUNT,
  FRAME_DATA,
  FRAME_END,
  FRAME_MARK,
  FRAME_START,
  FrameDecoder,
  ProtocolError,
  TOKEN_BYTES,
  createBodyHasher,
  decodeDeclaration,
  decodeNotes,
  notesHash,
} from './protocol.mjs';

const FLAG_TOKEN_COMPLETE = 1;
const FLAG_RELEASED = 2;
const FLAG_FAILED = 4;

// A lane only ever has a handful of takes overlapping; anything beyond this
// window means a peer is shipping sequences far out of order.
const MAX_INFLIGHT = 8;

class Take {
  constructor(streamId, takeSeq, takeId) {
    this.streamId = streamId;
    this.takeSeq = takeSeq >>> 0;
    this.takeId = takeId >>> 0;
    this.start = null;
    this.hasher = createBodyHasher();
    this.parts = new Map();
    this.framesSeen = 0;
    this.bytesSeen = 0;
    this.fragments = new Array(END_FRAGMENT_COUNT);
    this.fragmentsSeen = 0;
    this.token = null;
    this.flags = 0;
    this.dataCompleteAt = -1;
  }

  get started() {
    return this.start !== null;
  }

  allFramesPresent() {
    return (
      this.start !== null &&
      this.framesSeen === this.start.totalFrames &&
      this.bytesSeen === this.start.expectedBytes
    );
  }

  addFragment(index, slice) {
    if (index >= END_FRAGMENT_COUNT) {
      throw new ProtocolError(`end fragment index ${index} out of range`, 'BAD_TOKEN');
    }
    const value = slice >>> 0;
    if (this.fragments[index] === undefined) {
      this.fragments[index] = value;
      this.fragmentsSeen++;
    } else if (this.fragments[index] !== value) {
      throw new ProtocolError('conflicting end-token fragment', 'BAD_TOKEN');
    }
    if (this.fragmentsSeen === END_FRAGMENT_COUNT) this.finishToken();
  }

  finishToken() {
    const token = Buffer.allocUnsafe(TOKEN_BYTES);
    for (let i = 0; i < END_FRAGMENT_COUNT; i++) {
      token.writeUInt32LE(this.fragments[i], i * 4);
    }
    this.token = token;
    this.flags |= FLAG_TOKEN_COMPLETE;
    if (this.start !== null) this.checkTokenCounts();
  }

  checkTokenCounts() {
    if (this.token.readUInt16LE(8) !== this.start.totalFrames) {
      throw new ProtocolError('end token frame count disagrees with start', 'TOKEN_MISMATCH');
    }
    if (this.token.readUInt16LE(10) !== this.start.noteCount) {
      throw new ProtocolError('end token note count disagrees with start', 'TOKEN_MISMATCH');
    }
  }
}

export class LaneAssembler {
  constructor(streamId, clock = () => performance.now()) {
    this.streamId = streamId >>> 0;
    this.clock = clock;
    this.decoder = new FrameDecoder();
    this.inflight = new Map(); // takeSeq -> Take
    this.done = new Set(); // takeSeq already released
    this.highestSeqSeen = -1;
    this.released = 0;
    this.droppedStale = 0;
    this.errors = [];
    // Decoded wrong-beat declarations routed to this lane, in wire order.
    this.marks = [];
  }

  feed(chunk) {
    let frames;
    try {
      frames = this.decoder.feed(chunk);
    } catch (err) {
      this.errors.push(err);
      return [];
    }
    const out = [];
    for (const frame of frames) {
      if (frame.streamId !== this.streamId) {
        this.errors.push(new ProtocolError('frame routed to wrong lane', 'WRONG_LANE'));
        continue;
      }
      try {
        this.handle(frame, out);
      } catch (err) {
        this.errors.push(err);
        // A bad declaration is reported on its own; it must never tear down the
        // take it happens to reference.  Only take frames poison an inflight take.
        if (frame.type !== FRAME_MARK) {
          const take = this.inflight.get(frame.takeSeq >>> 0);
          if (take !== undefined) {
            take.flags |= FLAG_FAILED;
            this.inflight.delete(take.takeSeq);
          }
        }
      }
    }
    return out;
  }

  handle(frame, out) {
    switch (frame.type) {
      case FRAME_START:
        this.onStart(frame, out);
        break;
      case FRAME_DATA:
        this.onData(frame, out);
        break;
      case FRAME_END:
        this.onEnd(frame, out);
        break;
      case FRAME_MARK:
        this.onMark(frame);
        break;
      default:
        throw new ProtocolError(`unexpected frame type ${frame.type}`, 'BAD_TYPE');
    }
  }

  onMark(frame) {
    const decl = decodeDeclaration(frame.payload);
    if (decl.takeId !== (frame.takeId >>> 0) || decl.takeSeq !== (frame.takeSeq >>> 0)) {
      throw new ProtocolError('mark routing fields disagree with declaration payload', 'BAD_MARK');
    }
    this.marks.push({ streamId: this.streamId, ...decl });
  }

  takeFor(frame) {
    const takeSeq = frame.takeSeq >>> 0;
    if (this.done.has(takeSeq)) return null; // duplicate of a released take
    let take = this.inflight.get(takeSeq);
    if (take === undefined) {
      take = new Take(this.streamId, takeSeq, frame.takeId);
      this.inflight.set(takeSeq, take);
      if (takeSeq > this.highestSeqSeen) this.highestSeqSeen = takeSeq;
      this.evictIfCrowded();
    } else if (take.takeId !== (frame.takeId >>> 0)) {
      throw new ProtocolError('takeId disagrees within take sequence', 'TOKEN_MISMATCH');
    }
    return take;
  }

  evictIfCrowded() {
    while (this.inflight.size > MAX_INFLIGHT) {
      let oldestSeq = Infinity;
      let oldest = null;
      for (const [seq, take] of this.inflight) {
        if (!take.started && seq < oldestSeq) {
          oldestSeq = seq;
          oldest = take;
        }
      }
      if (oldest === null) {
        for (const [seq, take] of this.inflight) {
          if (seq < oldestSeq) {
            oldestSeq = seq;
            oldest = take;
          }
        }
      }
      this.inflight.delete(oldestSeq);
      this.droppedStale++;
    }
  }

  onStart(frame, out) {
    const take = this.takeFor(frame);
    if (take === null) return;
    if (take.started) {
      if (take.start.totalFrames !== frame.totalFrames || take.start.noteCount !== frame.noteCount) {
        throw new ProtocolError('duplicate start disagrees with first', 'TOKEN_MISMATCH');
      }
      return;
    }
    take.start = {
      totalFrames: frame.totalFrames,
      noteCount: frame.noteCount,
      expectedBytes: frame.expectedBytes,
    };
    for (const seq of take.parts.keys()) {
      if (seq >= frame.totalFrames) {
        throw new ProtocolError('data frame sequence out of range', 'BAD_FRAME_SEQ');
      }
    }
    if (take.bytesSeen > frame.expectedBytes) {
      throw new ProtocolError('take body exceeds declared byte count', 'BAD_BODY_LENGTH');
    }
    if (take.framesSeen === frame.totalFrames) take.dataCompleteAt = this.clock();
    if (take.flags & FLAG_TOKEN_COMPLETE) take.checkTokenCounts();
    this.maybeRelease(take, out);
  }

  onData(frame, out) {
    const take = this.takeFor(frame);
    if (take === null) return;
    const seq = frame.frameSeq;
    if (take.started && seq >= take.start.totalFrames) {
      throw new ProtocolError('data frame sequence out of range', 'BAD_FRAME_SEQ');
    }
    if (take.parts.has(seq)) {
      throw new ProtocolError(`duplicate data frame ${seq}`, 'DUPLICATE_FRAME');
    }
    take.parts.set(seq, Buffer.from(frame.payload));
    take.hasher.add(seq, frame.payload);
    take.framesSeen++;
    take.bytesSeen += frame.payload.length;
    if (take.started) {
      if (take.bytesSeen > take.start.expectedBytes) {
        throw new ProtocolError('take body exceeds declared byte count', 'BAD_BODY_LENGTH');
      }
      if (take.framesSeen === take.start.totalFrames) take.dataCompleteAt = this.clock();
    }
    this.maybeRelease(take, out);
  }

  onEnd(frame, out) {
    const take = this.takeFor(frame);
    if (take === null) {
      // Tail of a take this lane already released: stale duplicate, drop it.
      this.droppedStale++;
      return;
    }
    take.addFragment(frame.fragmentIndex, frame.tokenSlice);
    this.maybeRelease(take, out);
  }

  maybeRelease(take, out) {
    if (take.flags & (FLAG_RELEASED | FLAG_FAILED)) return;
    if (!(take.flags & FLAG_TOKEN_COMPLETE)) return;
    if (!take.allFramesPresent()) return;
    const digest = take.hasher.digest();
    if (
      digest.frames !== take.start.totalFrames ||
      digest.a !== take.token.readUInt32LE(0) ||
      digest.b !== take.token.readUInt32LE(4)
    ) {
      throw new ProtocolError('end token body hash mismatch', 'TOKEN_MISMATCH');
    }
    for (let i = 0; i < take.start.totalFrames; i++) {
      if (!take.parts.has(i)) {
        throw new ProtocolError(`missing data frame ${i}`, 'MISSING_FRAME');
      }
    }
    const body = Buffer.allocUnsafe(take.bytesSeen);
    let offset = 0;
    for (let i = 0; i < take.start.totalFrames; i++) {
      offset += take.parts.get(i).copy(body, offset);
    }
    const notes = decodeNotes(body, take.start.noteCount);
    take.flags |= FLAG_RELEASED;
    this.inflight.delete(take.takeSeq);
    this.done.add(take.takeSeq);
    this.released++;
    const now = this.clock();
    if (take.dataCompleteAt < 0) take.dataCompleteAt = now;
    out.push({
      streamId: this.streamId,
      takeId: take.takeId,
      takeSeq: take.takeSeq,
      notes,
      notesHash: notesHash(notes),
      dataCompleteAt: take.dataCompleteAt,
      readyAt: now,
      frames: take.start.totalFrames,
      bytes: take.bytesSeen,
    });
  }
}
