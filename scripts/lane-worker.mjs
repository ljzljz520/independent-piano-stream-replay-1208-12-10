// Lane worker for the dual-core soak.  Owns exactly one instrument's byte
// stream for the whole run and never blocks on another lane.
//
// Two timestamps are reported per released take:
//   dataCompleteAt  lane clock, the instant the lane had seen the take's last
//                   data frame (its own "collected" moment)
//   collectedAt     transport clock, the instant the take's final byte was
//                   posted by the driver (shared performance.timeOrigin)
// and both are compared against the release's `readyAt`.  The driver keeps
// queues short, so end-to-end latency reflects assembly work and IPC, not a
// piled-up backlog of future shows.

import { parentPort, workerData } from 'node:worker_threads';
import { LaneAssembler } from '../src/lane.mjs';

const { streamId } = workerData;
const lane = new LaneAssembler(streamId);
const releases = [];
const errors = [];
const lastPostedAt = new Map(); // takeSeq -> latest transport timestamp for its bytes

parentPort.on('message', (msg) => {
  if (msg.type === 'end') {
    parentPort.postMessage({ type: 'done', streamId, releases, errors });
    return;
  }
  if (msg.type === 'sync') {
    // Chunks posted before this sync have all been fed (port order is FIFO).
    parentPort.postMessage({ type: 'synced', id: msg.id });
    return;
  }
  const { showId, bytes, postedAt, takeSeq } = msg;
  const prev = lastPostedAt.get(takeSeq);
  if (prev === undefined || postedAt > prev) lastPostedAt.set(takeSeq, postedAt);
  const chunk = Buffer.from(bytes.buffer ?? bytes, bytes.byteOffset ?? 0, bytes.byteLength);
  const takes = lane.feed(chunk);
  if (lane.errors.length !== 0) {
    errors.push(...lane.errors.map((err) => `${err.code}:${err.message}`));
    lane.errors.length = 0;
  }
  for (const take of takes) {
    releases.push({
      showId,
      takeId: take.takeId,
      takeSeq: take.takeSeq,
      noteCount: take.notes.length,
      notesHash: take.notesHash,
      dataCompleteAt: take.dataCompleteAt,
      collectedAt: lastPostedAt.get(take.takeSeq) ?? -1,
      readyAt: take.readyAt,
    });
    lastPostedAt.delete(take.takeSeq);
  }
});
