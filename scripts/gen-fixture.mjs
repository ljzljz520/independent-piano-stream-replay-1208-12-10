// Builds a recorded take stream for the replay tests.
//
// Output is one JSON file: three instrument lanes whose frames are interleaved
// on a single wire, data frames shuffled within each take, and every end token
// delivered as three separate fragments.  Events alternate between instruments,
// so no lane can lean on another to make progress.
//
// The stale-tail trap is recorded explicitly.  For each lane:
//
//   take 0   delivered completely, frames shuffled
//   take 1   start + all data + 2 of 3 end fragments; one fragment held back
//   take 2   start + all data + 2 of 3 end fragments; one fragment held back
//   stale    take 1's held-back fragment, delivered now
//   final    take 2's held-back fragment, delivered last
//
// The stale fragment legitimately completes take 1, whose takeSeq is older.
// At the moment it arrives take 2 is open and is missing exactly one fragment,
// so an implementation that keys end fragments by "the take I am currently
// working on" feeds take 1's slice into take 2 and either seals it with the
// wrong token or loses take 1.  Correct behaviour routes the slice by its own
// takeSeq: take 1 completes, take 2 stays open until its own slice arrives.
//
// Usage: node scripts/gen-fixture.mjs [seed-hex]

import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { END_FRAGMENT_COUNT } from '../src/protocol.mjs';
import { STREAMS, makeTake, mulberry32, takeEvents } from '../src/synth.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, '..', 'fixtures', 'recorded-takes.json');

export function buildRecording(seed = 0x5eed) {
  const rand = mulberry32(seed);
  const takes = [];
  let takeId = 0x9000;
  const perLane = new Map();

  for (const { streamId } of STREAMS) {
    const laneTakes = [];
    for (let seq = 0; seq < 3; seq++) {
      laneTakes.push(makeTake(streamId, seq, takeId++, rand));
    }
    for (const take of laneTakes) {
      takes.push({
        streamId,
        takeId: take.takeId,
        takeSeq: take.takeSeq,
        totalFrames: take.totalFrames,
        noteCount: take.noteCount,
        bodyBytes: take.bodyBytes,
        notes: take.notes,
      });
    }
    const [t0, t1, t2] = laneTakes;
    const laneEvents = [];
    laneEvents.push(...takeEvents(t0, rand).events);
    const t1Parts = takeEvents(t1, rand, { withholdEndFragment: true });
    laneEvents.push(...t1Parts.events);
    const t2Parts = takeEvents(t2, rand, { withholdEndFragment: true });
    laneEvents.push(...t2Parts.events);
    // The old tail lands while take 2 is still missing its own final fragment.
    laneEvents.push(t1Parts.withheld);
    laneEvents.push(t2Parts.withheld);
    perLane.set(streamId, laneEvents);
  }

  // Round robin across instruments so the wire is genuinely interleaved.
  const events = [];
  const cursors = new Map([...perLane.keys()].map((id) => [id, 0]));
  for (;;) {
    let emitted = false;
    for (const id of perLane.keys()) {
      const list = perLane.get(id);
      const cursor = cursors.get(id);
      if (cursor < list.length) {
        events.push(list[cursor]);
        cursors.set(id, cursor + 1);
        emitted = true;
      }
    }
    if (!emitted) break;
  }

  return {
    seed,
    streams: STREAMS.map((s) => ({ ...s })),
    noteEncoding: 'pitch:u8,velocity:u8,startDelta:u16,durationTicks:u16',
    endFragmentCount: END_FRAGMENT_COUNT,
    staleTail: {
      takeSeq: 1,
      nextTakeSeq: 2,
      description:
        'take 1 fragment arrives while take 2 is missing its own fragment; must complete take 1 only, never take 2',
    },
    takes,
    events,
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const seed = process.argv[2] === undefined ? 0x5eed : Number.parseInt(process.argv[2], 16);
  if (!Number.isInteger(seed) || seed < 0) throw new Error('seed must be a hex integer');
  const recording = buildRecording(seed);
  writeFileSync(OUT, JSON.stringify(recording) + '\n');
  console.log(
    `wrote ${OUT}: ${recording.events.length} events, ${recording.takes.length} takes, seed=0x${seed.toString(16)}`,
  );
}
