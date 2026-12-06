/**
 * Generate module boundary — synthesizes grounded structured answers from labeled passages [P1..Pn].
 */
export {
  answerSegmentSchema,
  generateAnswerSchema,
  generateGroundedAnswer,
  labelPassages,
  type AnswerSegment,
  type GenerateAnswerOutput,
  type GenerateAnswerParams,
  type GenerateAnswerResult,
  type LabeledPassage,
} from './generate.js';
