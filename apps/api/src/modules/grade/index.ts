/**
 * Grade module boundary — scores retrieved chunks against RELEVANCE_THRESHOLD and LLM yes/no check.
 */
export {
  gradeCheckSchema,
  gradePassages,
  type GradeCheckResponse,
  type GradePassagesParams,
  type GradeResult,
} from './grade.js';
