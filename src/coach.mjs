// Coach-facing alias entry.  The implementation lives in ./practice.mjs; this
// module gives callers the product-domain name "Coach" without changing the
// canonical module.
export {
  PracticeError as CoachError,
  PracticeAssistant as CoachAssistant,
  PracticeAssistant as MakeupCoach,
  createPracticeAssistant as createCoachAssistant,
  createPracticeAssistant as createEnsembleCoach,
  buildPracticeQueue as buildCoachReviewQueue,
  buildPracticeSegments,
  groupConfirmedMarks as groupCoachMarks,
  materializeSegments,
  normalizeDeclaration,
  SEGMENT_KIND as CoachSegmentKind,
  REVIEW_STATE as CoachReviewState,
  PRACTICE_CODES as CoachCodes,
  // Canonical aliases defined next to the implementation.
  PracticeAssistant,
  PracticeCoach,
  EnsembleCoach,
  MakeupPracticeAssistant,
  createPracticeAssistant,
} from './practice.mjs';
