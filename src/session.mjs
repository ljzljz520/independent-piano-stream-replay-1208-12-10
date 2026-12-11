// Multi-instrument take assembly.
//
// Each instrument ("lane") assembles its own stream independently: the moment a
// lane holds all data frames plus its complete end token it is released, with no
// reference to the readiness of any other lane.  The session only enforces
// per-lane bookkeeping and forwards released takes in arrival order.
//
// A lane is single-threaded by contract: feed it from one consumer at a time.
// For multi-core throughput, give each lane its own worker and merge released
// takes in the UI; nothing here shares mutable state between lanes.

import { LaneAssembler } from './lane.mjs';
import { ProtocolError } from './protocol.mjs';

export class OverviewSession {
  constructor({ lanes, clock = () => performance.now(), onTake, onMark } = {}) {
    if (!lanes || lanes.length === 0) {
      throw new ProtocolError('session needs at least one lane', 'NO_LANES');
    }
    this.clock = clock;
    this.onTake = onTake;
    this.onMark = onMark;
    this.lanes = new Map();
    for (const spec of lanes) {
      const id = spec.streamId >>> 0;
      if (this.lanes.has(id)) {
        throw new ProtocolError(`duplicate lane streamId ${id}`, 'DUPLICATE_LANE');
      }
      this.lanes.set(id, new LaneAssembler(id, clock));
    }
    this.released = [];
    // Every wrong-beat declaration decoded from any lane, in ingest order.
    this.marks = [];
    this.droppedStale = 0;
    this.errors = [];
  }

  // Ingest one raw byte chunk for one lane.  Returns the takes released by this
  // chunk, in ready order, and also records them on the session.
  ingest(streamId, chunk) {
    const lane = this.lanes.get(streamId >>> 0);
    if (lane === undefined) {
      throw new ProtocolError(`unknown lane ${streamId}`, 'UNKNOWN_LANE');
    }
    const takes = lane.feed(chunk);
    if (lane.errors.length !== 0) {
      this.errors.push(...lane.errors);
      lane.errors.length = 0;
    }
    if (lane.marks.length !== 0) {
      for (const mark of lane.marks) {
        this.marks.push(mark);
        if (this.onMark !== undefined) this.onMark(mark);
      }
      lane.marks.length = 0;
    }
    this.droppedStale += lane.droppedStale;
    lane.droppedStale = 0;
    if (takes.length !== 0) {
      this.released.push(...takes);
      if (this.onTake !== undefined) {
        for (const take of takes) this.onTake(take);
      }
    }
    return takes;
  }

  get laneIds() {
    return [...this.lanes.keys()];
  }

  takesFor(streamId) {
    return this.released.filter((take) => take.streamId === (streamId >>> 0));
  }
}
