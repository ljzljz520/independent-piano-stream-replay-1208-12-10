// 补练助手（Makeup Practice Coach）。
//
// 站在多琴演奏总览（OverviewSession）之上，为合奏教练把各台琴已经确认的
// 错拍筛成个人加练片段：
//
//   1. 错拍声明要么随各琴字节流以 FRAME_MARK 帧到达（可被切成任意字节块
//      续送），要么以普通声明对象 addDeclaration 进入；
//   2. 只有 status=confirmed 的声明参与筛选，临时错拍（tentative）一律搁置；
//   3. 声明必须锚定一条已经闭合（release）的谱事件 take，否则进隔离区，
//      绝不用未闭合事件编造练习段；
//   4. 同一谱面坐标（measure/beat，或显式 groupKey）上、来自多台琴的已确认
//      错拍合并成一个 ensemble 合练段，只派一份；单琴坐标保留为 personal；
//   5. 整场数据收齐（seal 通过完整性核对）之前没有清单、不能定案、不能派送；
//   6. 清单与确认次序按谱面时间轴（measure, beat）原样复现闭合谱事件的顺序，
//      与字节到达次序无关；
//   7. 教练逐条试听把关：approve 后才允许系统自动派送；coachReturn 把条目
//      加入持久黑名单，之后任何一轮 autoDispatch 都严禁再派。
//
// 本模块不依赖 DOM / 音频设备；“试听”所需的真实音符随段内 anchors 一起给出，
// 由教练端渲染。

import { writeFileSync, readFileSync } from 'node:fs';
import { OverviewSession } from './session.mjs';
import { MARK_STATUS_CONFIRMED, MARK_STATUS_TENTATIVE } from './protocol.mjs';

export { MARK_STATUS_CONFIRMED, MARK_STATUS_TENTATIVE };

export const SEGMENT_KIND = Object.freeze({
  PERSONAL: 'personal',
  ENSEMBLE: 'ensemble',
});

export const REVIEW_STATE = Object.freeze({
  OPEN: 'open', // 已进清单，等待教练试听把关
  APPROVED: 'approved', // 教练通过
  RETURNED: 'returned', // 教练手动退回，进入自动派送黑名单
  DISPATCHED: 'dispatched', // 已正式往下派
});

export const PRACTICE_CODES = Object.freeze({
  NOT_READY: 'SESSION_NOT_COMPLETE',
  NOT_FOUND: 'SEGMENT_NOT_FOUND',
  NOT_APPROVED: 'NOT_COACH_APPROVED',
  RETURNED_BLOCKED: 'ITEM_RETURNED_BLOCKED',
  BAD_DECLARATION: 'BAD_DECLARATION',
  CONFLICT: 'DUPLICATE_MARK_CONFLICT',
  SEALED: 'SESSION_ALREADY_SEALED',
});

export class PracticeError extends Error {
  constructor(message, code = 'PRACTICE_ERROR') {
    super(message);
    this.name = 'PracticeError';
    this.code = code;
  }
}

const KNOWN_LANE_NAMES = new Map([
  ['piano', 0x11],
  ['钢琴', 0x11],
  ['cello', 0x22],
  ['大提琴', 0x22],
  ['flute', 0x33],
  ['长笛', 0x33],
]);

function asU32(value, fallback = 0) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'string' && value.trim() !== '' && Number.isNaN(Number(value))) {
    throw new PracticeError(`expected integer, got ${JSON.stringify(value)}`, PRACTICE_CODES.BAD_DECLARATION);
  }
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) {
    throw new PracticeError(`expected non-negative integer, got ${JSON.stringify(value)}`, PRACTICE_CODES.BAD_DECLARATION);
  }
  return Math.floor(n) >>> 0;
}

function resolveStatus(input) {
  const raw = input.status ?? input.state ?? input.verdict;
  if (raw === MARK_STATUS_CONFIRMED || raw === 'confirmed' || raw === 'confirmed' || raw === 'done' || raw === 'accepted') {
    return MARK_STATUS_CONFIRMED;
  }
  if (
    raw === MARK_STATUS_TENTATIVE ||
    raw === 'tentative' ||
    raw === 'provisional' ||
    raw === 'pending' ||
    raw === 'unconfirmed' ||
    raw === '临时'
  ) {
    return MARK_STATUS_TENTATIVE;
  }
  if (input.confirmed === true || input.isConfirmed === true) return MARK_STATUS_CONFIRMED;
  if (input.confirmed === false || input.isConfirmed === false) return MARK_STATUS_TENTATIVE;
  throw new PracticeError('declaration status must be confirmed or tentative', PRACTICE_CODES.BAD_DECLARATION);
}

function resolveLaneId(value) {
  if (value === undefined || value === null) {
    throw new PracticeError('declaration is missing streamId/lane', PRACTICE_CODES.BAD_DECLARATION);
  }
  if (typeof value === 'string') {
    const named = KNOWN_LANE_NAMES.get(value.toLowerCase());
    if (named !== undefined) return named;
  }
  return asU32(value);
}

// Accepts both wire-decoded records (numeric status) and fixture/JSON records
// (string status plus common aliases).  Returns the canonical declaration.
export function normalizeDeclaration(input) {
  if (input === null || typeof input !== 'object') {
    throw new PracticeError('declaration must be an object', PRACTICE_CODES.BAD_DECLARATION);
  }
  const markId = asU32(input.markId ?? input.id ?? input.declarationId);
  const streamId = resolveLaneId(input.streamId ?? input.laneId ?? input.lane ?? input.instrument);
  const takeId = asU32(input.takeId ?? input.take ?? 0);
  const takeSeq = asU32(input.takeSeq ?? input.seq ?? 0);
  const measure = asU32(input.measure ?? input.bar ?? input.measureNo ?? input.barNo ?? 0);
  const beat = asU32(input.beat ?? input.beatIndex ?? input.position ?? 0);
  const status = resolveStatus(input);
  let flags = asU32(input.flags ?? 0);
  const scope = String(input.scope ?? input.kind ?? '').toLowerCase();
  if (input.ensemble === true || scope === 'ensemble' || scope === 'all' || scope === '全员') {
    flags |= 1;
  }
  const groupKey =
    input.groupKey === undefined || input.groupKey === null || input.groupKey === ''
      ? input.groupId ?? input.slotKey ?? undefined
      : input.groupKey;
  const ensembleLanes = Array.isArray(input.laneIds ?? input.ensembleLanes ?? input.lanes)
    ? (input.laneIds ?? input.ensembleLanes ?? input.lanes).map(resolveLaneId)
    : undefined;
  return {
    markId,
    markKey: `mark:${markId}`,
    streamId,
    takeId,
    takeSeq,
    measure,
    beat,
    status,
    flags: flags & 0xff,
    groupKey: groupKey === undefined ? undefined : String(groupKey),
    ensembleLanes,
  };
}

export function slotKeyOf(mark) {
  return mark.groupKey ?? `m${mark.measure}:b${mark.beat}`;
}

export function segmentIdForSlot(slotKey) {
  return `practice:${slotKey}`;
}

// Group confirmed declarations by shared score slot.  The returned groups are
// unordered; materializeSegments applies the canonical score order.
export function groupConfirmedMarks(declarations) {
  const groups = new Map();
  for (const raw of declarations) {
    const mark = raw.status === undefined ? normalizeDeclaration(raw) : raw;
    if (mark.status !== MARK_STATUS_CONFIRMED) continue;
    const key = slotKeyOf(mark);
    let group = groups.get(key);
    if (group === undefined) {
      group = {
        slotKey: key,
        measure: mark.measure,
        beat: mark.beat,
        groupKey: mark.groupKey,
        marks: [],
        laneSet: new Set(),
        explicitLanes: new Set(),
        ensembleFlag: false,
      };
      groups.set(key, group);
    }
    group.marks.push(mark);
    group.laneSet.add(mark.streamId);
    if ((mark.flags & 1) !== 0) group.ensembleFlag = true;
    if (Array.isArray(mark.ensembleLanes)) {
      for (const laneId of mark.ensembleLanes) group.explicitLanes.add(laneId >>> 0);
    }
  }
  return [...groups.values()];
}

function compareScorePosition(a, b) {
  return a.measure - b.measure || a.beat - b.beat || a.slotKey.localeCompare(b.slotKey);
}

// Turn grouped marks into reviewable segments.  resolveAnchor(mark) returns the
// closed score event the declaration points at (a released take or a catalog
// measure), or null when that event is not closed yet.
export function materializeSegments(groups, { laneOrder = new Map(), limit = Infinity, resolveAnchor } = {}) {
  const quarantine = [];
  const segments = [];
  for (const group of groups) {
    const anchors = [];
    for (const mark of group.marks) {
      const anchor = resolveAnchor === undefined ? { closed: true } : resolveAnchor(mark, group);
      if (anchor === null || anchor === undefined) {
        quarantine.push({ mark, reason: 'ANCHOR_EVENT_NOT_CLOSED' });
        continue;
      }
      anchors.push({ mark, anchor });
    }
    if (anchors.length === 0) {
      // Every mark of the group was already recorded in quarantine above.
      continue;
    }
    const laneIds = new Set(group.laneSet);
    for (const laneId of group.explicitLanes) laneIds.add(laneId);
    for (const { mark } of anchors) laneIds.add(mark.streamId);
    const orderedLanes = [...laneIds].sort((a, b) => {
      const oa = laneOrder.has(a) ? laneOrder.get(a) : Number.MAX_SAFE_INTEGER;
      const ob = laneOrder.has(b) ? laneOrder.get(b) : Number.MAX_SAFE_INTEGER;
      return oa - ob || a - b;
    });
    const isEnsemble = group.ensembleFlag || orderedLanes.length >= 2;
    const markIds = anchors.map(({ mark }) => mark.markId).sort((a, b) => a - b);
    const closedEvents = anchors.map(({ mark, anchor }) => ({
      markId: mark.markId,
      streamId: mark.streamId,
      takeId: anchor.takeId ?? mark.takeId,
      takeSeq: anchor.takeSeq ?? mark.takeSeq,
      noteCount: anchor.noteCount ?? null,
      notesHash: anchor.notesHash ?? null,
      notes: anchor.notes ?? null,
      measure: mark.measure,
      beat: mark.beat,
    }));
    segments.push({
      id: segmentIdForSlot(group.slotKey),
      slotKey: group.slotKey,
      measure: group.measure,
      beat: group.beat,
      kind: isEnsemble ? SEGMENT_KIND.ENSEMBLE : SEGMENT_KIND.PERSONAL,
      laneIds: orderedLanes,
      markIds,
      marks: anchors.map(({ mark }) => mark),
      closedEvents,
      state: REVIEW_STATE.OPEN,
      orderIndex: -1,
    });
  }
  segments.sort(compareScorePosition);
  const chosen = Number.isFinite(limit) ? segments.slice(0, limit) : segments;
  chosen.forEach((segment, index) => {
    segment.orderIndex = index;
  });
  return { segments: chosen, quarantine, totalGroups: segments.length };
}

// Session-backed construction: every declaration must anchor to a take the lane
// assembler actually released (the closed score events).
export function buildPracticeSegments({ declarations, releasedTakes = [], laneOrder = new Map(), limit = Infinity } = {}) {
  const takesBySeq = new Map();
  for (const take of releasedTakes) {
    takesBySeq.set(`${take.streamId >>> 0}:${take.takeSeq >>> 0}`, take);
  }
  const normalized = declarations.map((d) => (d.status === undefined ? normalizeDeclaration(d) : d));
  const tentative = normalized.filter((d) => d.status === MARK_STATUS_TENTATIVE);
  const groups = groupConfirmedMarks(normalized);
  const { segments, quarantine, totalGroups } = materializeSegments(groups, {
    laneOrder,
    limit,
    resolveAnchor(mark) {
      const take = takesBySeq.get(`${mark.streamId}:${mark.takeSeq}`);
      if (take === undefined) return null;
      if (mark.takeId !== 0 && take.takeId !== mark.takeId) return null;
      return {
        takeId: take.takeId,
        takeSeq: take.takeSeq,
        noteCount: take.notes.length,
        notesHash: take.notesHash,
        notes: take.notes,
      };
    },
  });
  return { segments, tentative, quarantine, totalGroups };
}

function defaultClock() {
  return performance.now();
}

export class PracticeAssistant {
  constructor(options = {}) {
    const laneSpecs = options.lanes ?? [];
    this.laneOrder = new Map();
    laneSpecs.forEach((spec, index) => {
      this.laneOrder.set((typeof spec === 'number' ? spec : spec.streamId) >>> 0, index);
    });
    this.clock = options.clock ?? defaultClock;
    this.onDispatch = options.onDispatch ?? undefined;

    if (options.session !== undefined || options.overview !== undefined) {
      this.session = options.session ?? options.overview;
      for (const id of this.session.laneIds) {
        if (!this.laneOrder.has(id)) this.laneOrder.set(id, this.laneOrder.size);
      }
    } else {
      if (laneSpecs.length === 0) {
        throw new PracticeError('PracticeAssistant needs lanes or an existing OverviewSession', PRACTICE_CODES.BAD_DECLARATION);
      }
      this.session = new OverviewSession({ lanes: laneSpecs, clock: this.clock });
    }

    // Completeness manifest from the acceptance data, e.g.
    // { takeCount: 9, takesByLane: {17:3,34:3,51:3}, declarations: 34,
    //   confirmedMarks: 30, tentativeMarks: 4 }
    this.expected = options.expected ?? null;

    this.declarations = [];
    this._markIndex = new Map(); // markKey -> canonical declaration
    this._sessionMarkCursor = 0;

    this.sealed = false;
    this.queue = null;
    this.segmentsById = new Map();
    this.tentative = [];
    this.quarantine = [];

    this.decisions = new Map(); // segmentId -> latest decision
    this.decisionLog = [];
    // Coach-manual-return blacklist.  Survives queue rebuilds and can be
    // serialized to a later assistant instance via exportState/returnedIds.
    this.returnedIds = new Set(options.returnedIds ?? []);
    this.dispatches = [];
    this._dispatchSeq = 0;

    // Marks already decoded by an injected session are part of the input.
    this._drainSessionMarks();
  }

  get isComplete() {
    return this.sealed;
  }

  // Alias kept for readability at call sites.
  get canReview() {
    return this.sealed;
  }

  get returnedBlacklist() {
    return [...this.returnedIds];
  }

  // Feed one raw byte chunk for one piano's stream.  Delegates to the overview
  // session (take assembly + mark-frame decoding) and collects declarations.
  ingest(streamId, chunk) {
    const takes = this.session.ingest(streamId, chunk);
    this._drainSessionMarks();
    return takes;
  }

  _drainSessionMarks() {
    const all = this.session.marks ?? [];
    while (this._sessionMarkCursor < all.length) {
      this._accept(all[this._sessionMarkCursor]);
      this._sessionMarkCursor++;
    }
  }

  // Add a declaration object from a JSON acceptance document or another source.
  addDeclaration(input) {
    if (this.sealed) {
      throw new PracticeError('session already sealed; declarations must arrive before finalization', PRACTICE_CODES.SEALED);
    }
    const mark = normalizeDeclaration(input);
    this._accept(mark);
    return mark;
  }

  _accept(mark) {
    const markKey = mark.markKey ?? `mark:${mark.markId >>> 0}`;
    const existing = this._markIndex.get(markKey);
    if (existing !== undefined) {
      if (
        existing.streamId !== mark.streamId ||
        existing.measure !== mark.measure ||
        existing.beat !== mark.beat ||
        existing.status !== mark.status ||
        (existing.groupKey ?? null) !== (mark.groupKey ?? null)
      ) {
        throw new PracticeError(`conflicting duplicate declaration ${mark.markId}`, PRACTICE_CODES.CONFLICT);
      }
      return existing;
    }
    this._markIndex.set(markKey, mark);
    this.declarations.push(mark);
    return mark;
  }

  // Verify the whole session has actually arrived: every expected lane/take and
  // every declaration count in the manifest must match.  Returns a report;
  // seal() throws when it is not complete.
  checkCompleteness() {
    const reasons = [];
    const expected = this.expected;
    const released = this.session.released ?? [];
    if (expected) {
      if (Array.isArray(expected.lanes)) {
        for (const spec of expected.lanes) {
          const id = (typeof spec === 'number' ? spec : spec.streamId) >>> 0;
          if (!this.session.lanes.has(id)) reasons.push(`lane ${id} missing`);
        }
      }
      if (expected.takesByLane) {
        for (const [rawId, count] of Object.entries(expected.takesByLane)) {
          const id = Number(rawId) >>> 0;
          const actual = this.session.takesFor(id).length;
          if (actual !== count) reasons.push(`lane ${id}: ${actual}/${count} closed takes`);
        }
      }
      if (expected.takeCount !== undefined && released.length !== expected.takeCount) {
        reasons.push(`closed takes ${released.length}/${expected.takeCount}`);
      }
      const confirmed = this.declarations.filter((d) => d.status === MARK_STATUS_CONFIRMED).length;
      const tentative = this.declarations.filter((d) => d.status === MARK_STATUS_TENTATIVE).length;
      if (expected.declarations !== undefined && this.declarations.length !== expected.declarations) {
        reasons.push(`declarations ${this.declarations.length}/${expected.declarations}`);
      }
      if (expected.confirmedMarks !== undefined && confirmed !== expected.confirmedMarks) {
        reasons.push(`confirmed marks ${confirmed}/${expected.confirmedMarks}`);
      }
      if (expected.tentativeMarks !== undefined && tentative !== expected.tentativeMarks) {
        reasons.push(`tentative marks ${tentative}/${expected.tentativeMarks}`);
      }
    }
    if ((this.session.errors ?? []).length !== 0) {
      reasons.push(`${this.session.errors.length} protocol error(s)`);
    }
    return { complete: reasons.length === 0, reasons };
  }

  // Finalize the session and build the coach review queue in canonical score
  // order.  Never produces a queue before the whole session is collected.
  seal() {
    if (this.sealed) return this.queue;
    this._drainSessionMarks();
    const report = this.checkCompleteness();
    if (!report.complete) {
      throw new PracticeError(
        `whole session not collected yet; cannot finalize: ${report.reasons.join('; ')}`,
        PRACTICE_CODES.NOT_READY,
      );
    }
    const built = buildPracticeSegments({
      declarations: this.declarations,
      releasedTakes: this.session.released,
      laneOrder: this.laneOrder,
    });
    this.tentative = built.tentative;
    this.quarantine = built.quarantine;
    this.queue = built.segments;
    this.segmentsById.clear();
    for (const segment of this.queue) {
      this.segmentsById.set(segment.id, segment);
      if (this.returnedIds.has(segment.id)) segment.state = REVIEW_STATE.RETURNED;
    }
    this.sealed = true;
    this.reviewReadyAt = this.clock();
    return this.queue;
  }

  // The coach-facing ordered list.  Throws until seal() has proven the session
  // complete, so callers cannot accidentally review an unfinished session.
  reviewQueue() {
    if (!this.sealed || this.queue === null) {
      throw new PracticeError('review queue is not ready: session data not fully collected', PRACTICE_CODES.NOT_READY);
    }
    return this.queue;
  }

  getSegment(id) {
    if (!this.sealed) {
      throw new PracticeError('review queue is not ready', PRACTICE_CODES.NOT_READY);
    }
    const segment = this.segmentsById.get(id);
    if (segment === undefined) {
      throw new PracticeError(`unknown practice segment ${id}`, PRACTICE_CODES.NOT_FOUND);
    }
    return segment;
  }

  _recordDecision(segment, verdict, meta) {
    const entry = {
      segmentId: segment.id,
      verdict,
      at: this.clock(),
      reason: meta?.reason ?? meta?.note ?? '',
      ...(meta && typeof meta === 'object' ? { meta: { ...meta } } : {}),
    };
    this.decisionLog.push(entry);
    this.decisions.set(segment.id, entry);
    return entry;
  }

  // Coach listened and passes the segment.  Approval is the gate for dispatch.
  coachApprove(id, meta = {}) {
    const segment = this.getSegment(id);
    if (segment.state !== REVIEW_STATE.DISPATCHED) segment.state = REVIEW_STATE.APPROVED;
    this._recordDecision(segment, 'approve', meta);
    return segment;
  }

  // Coach manually returns the segment for re-practice.  The id enters the
  // permanent auto-dispatch blacklist.
  coachReturn(id, reason = '', meta = {}) {
    const segment = this.getSegment(id);
    segment.state = REVIEW_STATE.RETURNED;
    this.returnedIds.add(segment.id);
    this._recordDecision(segment, 'return', { ...meta, reason });
    return segment;
  }

  // Generic coach verdict entry point: 'approve'/'pass'/'通过' or
  // 'return'/'reject'/'退回'.
  coachReview(id, verdict, meta = {}) {
    const v = String(verdict).toLowerCase();
    if (v === 'approve' || v === 'approved' || v === 'pass' || v === '通过' || v === '准') {
      return this.coachApprove(id, meta);
    }
    if (v === 'return' || v === 'returned' || v === 'reject' || v === 'rejected' || v === '退回' || v === '打回') {
      return this.coachReturn(id, meta.reason ?? '', meta);
    }
    throw new PracticeError(`unknown coach verdict ${JSON.stringify(verdict)}`, PRACTICE_CODES.BAD_DECLARATION);
  }

  isAutoDispatchBlocked(id) {
    return this.returnedIds.has(id);
  }

  _dispatch(segment, automatic) {
    if (segment.state === REVIEW_STATE.DISPATCHED) {
      return this.dispatches.find((receipt) => receipt.segmentId === segment.id) ?? null;
    }
    const receipt = {
      seq: ++this._dispatchSeq,
      segmentId: segment.id,
      kind: segment.kind,
      slotKey: segment.slotKey,
      measure: segment.measure,
      beat: segment.beat,
      laneIds: [...segment.laneIds],
      // An ensemble segment is one joint rehearsal order regardless of how many
      // pianos are in it; a personal segment is one order for its single lane.
      copies: segment.kind === SEGMENT_KIND.ENSEMBLE ? 1 : segment.laneIds.length,
      automatic,
      at: this.clock(),
    };
    this.dispatches.push(receipt);
    segment.state = REVIEW_STATE.DISPATCHED;
    if (this.onDispatch !== undefined) this.onDispatch(receipt, segment);
    return receipt;
  }

  // Explicitly send one coach-approved segment downstream.  Manually returned
  // items are hard-blocked: the assistant never forwards a returned entry.
  dispatchSegment(id) {
    const segment = this.getSegment(id);
    if (this.returnedIds.has(segment.id)) {
      throw new PracticeError(
        `segment ${id} was manually returned by the coach and is blacklisted from dispatch`,
        PRACTICE_CODES.RETURNED_BLOCKED,
      );
    }
    if (segment.state === REVIEW_STATE.DISPATCHED) {
      return this.dispatches.find((r) => r.segmentId === segment.id);
    }
    if (segment.state !== REVIEW_STATE.APPROVED) {
      throw new PracticeError(
        `segment ${id} has not passed coach listening review`,
        PRACTICE_CODES.NOT_APPROVED,
      );
    }
    return this._dispatch(segment, false);
  }

  // System automatic forwarding.  In confirmation order it sends every
  // coach-approved segment that is not already dispatched and is not on the
  // manual-return blacklist.  Returned entries are skipped silently and forever.
  autoDispatch() {
    if (!this.sealed) {
      throw new PracticeError('cannot auto-dispatch before the session is finalized', PRACTICE_CODES.NOT_READY);
    }
    const receipts = [];
    for (const segment of this.queue) {
      if (this.returnedIds.has(segment.id)) continue;
      if (segment.state !== REVIEW_STATE.APPROVED) continue;
      if (segment.state === REVIEW_STATE.DISPATCHED) continue;
      receipts.push(this._dispatch(segment, true));
    }
    return receipts;
  }

  // Persist the review ledger so a later round / process can honour returns.
  exportState() {
    return {
      version: 1,
      returnedIds: [...this.returnedIds],
      decisionLog: this.decisionLog.map((entry) => ({ ...entry })),
      dispatches: this.dispatches.map((receipt) => ({ ...receipt, laneIds: [...receipt.laneIds] })),
    };
  }

  // File-backed ledger for cross-process return blacklists.
  saveLedger(path) {
    writeFileSync(path, JSON.stringify(this.exportState(), null, 2) + '\n');
    return path;
  }

  static readLedger(path) {
    return JSON.parse(readFileSync(path, 'utf8'));
  }

  // ---- Compatibility aliases for coach-facing call styles ----
  feed(streamId, chunk) {
    return this.ingest(streamId, chunk);
  }

  list() {
    return this.reviewQueue();
  }

  approve(id, meta) {
    return this.coachApprove(id, meta);
  }

  reject(id, reason = '', meta = {}) {
    return this.coachReturn(id, reason, meta);
  }

  returnSegment(id, reason = '', meta = {}) {
    return this.coachReturn(id, reason, meta);
  }

  dispatch(id) {
    return this.dispatchSegment(id);
  }

  sendDownstream(id) {
    return this.dispatchSegment(id);
  }

  dispatchPending() {
    return this.autoDispatch();
  }

  dispatchApproved() {
    return this.autoDispatch();
  }

  stats() {
    const confirmed = this.declarations.filter((d) => d.status === MARK_STATUS_CONFIRMED).length;
    const tentative = this.declarations.length - confirmed;
    const counts = { open: 0, approved: 0, returned: 0, dispatched: 0 };
    let personal = 0;
    let ensemble = 0;
    if (this.queue) {
      for (const segment of this.queue) {
        counts[segment.state] = (counts[segment.state] ?? 0) + 1;
        if (segment.kind === SEGMENT_KIND.ENSEMBLE) ensemble++;
        else personal++;
      }
    }
    return {
      sealed: this.sealed,
      declarations: this.declarations.length,
      confirmedMarks: confirmed,
      tentativeMarks: tentative,
      segments: this.queue?.length ?? 0,
      personalSegments: personal,
      ensembleSegments: ensemble,
      reviewStates: counts,
      returnedBlacklist: this.returnedIds.size,
      dispatches: this.dispatches.length,
      quarantine: this.quarantine.length,
    };
  }
}

// Descriptive aliases for callers that prefer the product name.
export const PracticeCoach = PracticeAssistant;
export const MakeupPracticeAssistant = PracticeAssistant;
export const EnsembleCoach = PracticeAssistant;
export const MakeupCoach = PracticeAssistant;

export function createPracticeAssistant(options) {
  return new PracticeAssistant(options);
}

export const createEnsembleCoach = createPracticeAssistant;

// Functional entry point: build the ordered review list from raw inputs without
// owning a session.  Returns the segments array (canonical order).
export function buildPracticeQueue(input) {
  return buildPracticeSegments(input).segments;
}

export const groupWrongBeats = groupConfirmedMarks;
