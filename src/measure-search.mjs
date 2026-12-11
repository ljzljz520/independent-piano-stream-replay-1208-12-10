// Large-catalog measure retrieval for the performance gate.
//
// The acceptance scale is 120,000 measures searched on a four-core machine; the
// first round of 20 reviewable practice segments must be ready within 1.4 s.
// The catalog is a flat, densely indexed measure array so a full retrieval scan
// is a linear pass with a Map lookup per measure; the benchmark shards the scan
// across four worker threads (one per core) and merges the marked slots.

import { MARK_STATUS_CONFIRMED } from './protocol.mjs';
import { groupConfirmedMarks, materializeSegments } from './practice.mjs';

export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), 0x61d2b2f);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeMeasure(index, rand) {
  const noteCount = 3 + Math.floor(rand() * 5);
  const notes = new Array(noteCount);
  let tick = 0;
  for (let i = 0; i < noteCount; i++) {
    if (i !== 0) tick += 40 + Math.floor(rand() * 120);
    notes[i] = {
      pitch: 48 + Math.floor(rand() * 48),
      velocity: 50 + Math.floor(rand() * 77),
      startTick: tick,
      durationTicks: 10 + Math.floor(rand() * 160),
    };
  }
  return { measure: index, notes };
}

export class MeasureCatalog {
  constructor(measures) {
    this.measures = measures;
    this.byMeasure = new Map(measures.map((measure) => [measure.measure, measure]));
  }

  static generate(count, seed = 0x51a7) {
    return MeasureCatalog.generateRange(0, count, seed);
  }

  // Generate the contiguous global measure range [start, end).  Seeding from
  // the range start keeps every shard's measures identical to a single global
  // generation when shards partition the index range.
  static generateRange(start, end, seed = 0x51a7) {
    const rand = mulberry32((seed ^ Math.imul(start, 0x9e3779b1)) >>> 0);
    const measures = new Array(Math.max(0, end - start));
    for (let i = start; i < end; i++) measures[i - start] = makeMeasure(i, rand);
    return new MeasureCatalog(measures);
  }

  get size() {
    return this.measures.length;
  }

  // Full linear retrieval scan: return every catalog measure that carries one
  // of the wanted (measure, beat) slots, with the matched beats.
  scanSlots(slots) {
    const wantedByMeasure = new Map();
    for (const slot of slots) {
      const measure = slot.measure >>> 0;
      const beat = slot.beat >>> 0;
      let beats = wantedByMeasure.get(measure);
      if (beats === undefined) {
        beats = new Set();
        wantedByMeasure.set(measure, beats);
      }
      beats.add(beat);
    }
    const hits = [];
    for (const catalogMeasure of this.measures) {
      const beats = wantedByMeasure.get(catalogMeasure.measure);
      if (beats !== undefined) {
        hits.push({
          measure: catalogMeasure.measure,
          matchedBeats: [...beats].sort((a, b) => a - b),
          catalog: catalogMeasure,
        });
      }
    }
    return hits;
  }
}

// Deterministic scale marks: enough confirmed slots scattered across the whole
// catalog to form a first round of `limit` segments.  A few slots are tripled
// across lanes so the scale path exercises ensemble dedup too.
export function generateScaleMarks({ totalMeasures = 120000, count = 48, seed = 0x5c4a1, lanes = [0x11, 0x22, 0x33] } = {}) {
  const rand = mulberry32(seed >>> 0);
  const marks = [];
  let markId = 1;
  const usedMeasures = new Set();
  const nextMeasure = () => {
    let measure;
    do {
      measure = 1 + Math.floor(rand() * (totalMeasures - 2));
    } while (usedMeasures.has(measure));
    usedMeasures.add(measure);
    return measure;
  };
  for (let i = 0; i < count; i++) {
    const measure = nextMeasure();
    const beat = Math.floor(rand() * 4);
    if (i < 6) {
      // Six all-hands slots: one confirmed declaration per lane at the same
      // score coordinate; grouping must collapse each triple to one segment.
      const anchorSeq = i % 3;
      for (const streamId of lanes) {
        marks.push({
          markId: markId++,
          streamId,
          takeId: 0x9000 + anchorSeq,
          takeSeq: anchorSeq,
          measure,
          beat,
          status: MARK_STATUS_CONFIRMED,
        });
      }
    } else {
      const streamId = lanes[i % lanes.length];
      marks.push({
        markId: markId++,
        streamId,
        takeId: 0x9000 + (i % 3),
        takeSeq: i % 3,
        measure,
        beat,
        status: MARK_STATUS_CONFIRMED,
      });
    }
  }
  return marks;
}

function anchorFromCatalogMeasure(measure) {
  return {
    takeId: 0,
    takeSeq: 0,
    noteCount: measure.notes.length,
    notesHash: null,
    notes: measure.notes,
  };
}

// In-process retrieval + first-round materialization (used by the perf test).
// Timing the returned call covers the full 120k-measure scan and segment build.
export function retrieveReviewRound({ catalog, declarations, limit = 20, laneOrder = new Map() }) {
  const confirmed = declarations.filter(
    (d) => d.status === MARK_STATUS_CONFIRMED || d.status === undefined,
  );
  const scanHits = catalog.scanSlots(confirmed);
  const hitByMeasure = new Map(scanHits.map((hit) => [hit.measure, hit.catalog]));
  const groups = groupConfirmedMarks(confirmed);
  const { segments, quarantine } = materializeSegments(groups, {
    laneOrder,
    limit,
    resolveAnchor(mark) {
      const measure = hitByMeasure.get(mark.measure);
      return measure === undefined ? null : anchorFromCatalogMeasure(measure);
    },
  });
  return { segments, quarantine, scannedMeasures: catalog.size, matchedMeasures: scanHits.length };
}

// Worker-backed merge path: workers return shard scan hits carrying the matched
// catalog measures; the driver groups and builds the first reviewable round.
export function materializeRoundFromHits({ declarations, hits, limit = 20, laneOrder = new Map() }) {
  const hitByMeasure = new Map();
  for (const hit of hits) {
    const measure = hit.catalog ?? { measure: hit.measure, notes: hit.notes ?? [] };
    hitByMeasure.set(hit.measure, measure);
  }
  const confirmed = declarations.filter((d) => d.status === MARK_STATUS_CONFIRMED);
  const groups = groupConfirmedMarks(confirmed);
  const { segments, quarantine } = materializeSegments(groups, {
    laneOrder,
    limit,
    resolveAnchor(mark) {
      const measure = hitByMeasure.get(mark.measure);
      return measure === undefined ? null : anchorFromCatalogMeasure(measure);
    },
  });
  return { segments, quarantine };
}
