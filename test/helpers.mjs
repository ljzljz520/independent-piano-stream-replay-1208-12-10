import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));

export const recording = JSON.parse(
  readFileSync(join(HERE, '..', 'fixtures', 'recorded-takes.json'), 'utf8'),
);

export function eventsFor(streamId) {
  return recording.events.filter((event) => event.streamId === streamId);
}

export function takesFor(streamId) {
  return recording.takes
    .filter((take) => take.streamId === streamId)
    .sort((a, b) => a.takeSeq - b.takeSeq);
}

export function expectedNotes(streamId) {
  return new Map(takesFor(streamId).map((take) => [take.takeId, take.notes]));
}

// A replay clock: every ingest call advances by one tick, so latency and
// ordering are exact and reproducible without wall-clock flake.
export function steppingClock() {
  let now = 0;
  const clock = () => now;
  clock.step = () => {
    now += 1;
    return now;
  };
  return clock;
}
