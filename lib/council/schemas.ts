import { z } from "zod";

/**
 * Structured-output schemas shared by the specialists, the lead reviewer, the UI,
 * the MCP server, and the eval harness. Structured outputs require every object to
 * be closed (`additionalProperties: false`), and optional data is expressed as
 * `nullable` rather than `optional` so the JSON Schema stays simple.
 */

export const Severity = z.enum(["critical", "high", "medium", "low", "info"]);
export type Severity = z.infer<typeof Severity>;

export const SEVERITY_ORDER: Severity[] = ["critical", "high", "medium", "low", "info"];

export const Category = z.enum([
  "security",
  "correctness",
  "performance",
  "tests",
  "maintainability",
]);
export type Category = z.infer<typeof Category>;

const CATEGORY_ALIASES: Record<string, Category> = {
  security: "security",
  sec: "security",
  correctness: "correctness",
  logic: "correctness",
  bug: "correctness",
  bugs: "correctness",
  performance: "performance",
  perf: "performance",
  tests: "tests",
  test: "tests",
  testing: "tests",
  "test coverage": "tests",
  maintainability: "maintainability",
  maintenance: "maintainability",
  style: "maintainability",
  quality: "maintainability",
};

export function normaliseCategory(value: unknown): Category | null {
  if (typeof value !== "string") return null;
  const key = value.trim().toLowerCase().replace(/[_-]+/g, " ").replace(/\s+reviewer$/, "");
  return CATEGORY_ALIASES[key] ?? null;
}

/**
 * Models name the specialists in slightly different ways ("test" for the test
 * reviewer); a review should not fail validation over a plural. The JSON Schema
 * sent to the model is still the exact enum; parsing is what becomes tolerant.
 */
const TolerantCategory = z.preprocess((v) => normaliseCategory(v) ?? v, Category);

export const Finding = z.object({
  title: z.string().describe("One line, specific, names the problem (not the file)."),
  severity: Severity,
  category: TolerantCategory,
  file: z.string().describe("Path exactly as shown in the diff headers."),
  line_start: z
    .number()
    .nullable()
    .describe("New-file line number where the problem starts, from the annotated diff."),
  line_end: z.number().nullable().describe("New-file line number where it ends, or null."),
  evidence: z
    .string()
    .describe("The exact code (1-6 lines) from the diff or read_file that shows the problem."),
  explanation: z
    .string()
    .describe("Why this is a problem and what goes wrong; concrete, 1-4 sentences."),
  suggestion: z.string().describe("How to fix it. Include a code snippet when it is short."),
  confidence: z
    .number()
    .describe("0.0-1.0: how sure you are this is a real issue after checking context."),
});
export type Finding = z.infer<typeof Finding>;

export const SpecialistReport = z.object({
  findings: z.array(Finding),
  summary: z
    .string()
    .describe("2-4 sentences: what you checked, what you found, and anything you could not verify."),
  files_read: z
    .array(z.string())
    .describe("Paths you opened with read_file beyond the diff (may be empty)."),
});
export type SpecialistReport = z.infer<typeof SpecialistReport>;

export const VerifiedFinding = Finding.extend({
  id: z.string().describe("Stable id like F1, F2 ... in the order listed."),
  status: z
    .enum(["confirmed", "downgraded", "dismissed"])
    .describe("confirmed = real issue; downgraded = real but less severe than reported; dismissed = false positive or out of scope."),
  verification_note: z
    .string()
    .describe("What you did to verify it (e.g. read lines 40-80 of x.ts) and the outcome."),
  reported_by: z
    .array(TolerantCategory)
    .describe("Which specialists raised this or an overlapping finding: security, correctness, performance, tests, maintainability."),
});
export type VerifiedFinding = z.infer<typeof VerifiedFinding>;

export const LeadReview = z.object({
  verdict: z.enum(["approve", "comment", "request_changes"]),
  risk: z.enum(["low", "moderate", "high"]).describe("Overall risk of merging as-is."),
  summary: z
    .string()
    .describe("The review opening: what the PR does, the most important issues, and the recommendation. 3-6 sentences, written to the author."),
  findings: z.array(VerifiedFinding),
  strengths: z
    .array(z.string())
    .describe("Things the PR does well that are worth keeping (0-4 items, specific)."),
  suggested_tests: z
    .array(z.string())
    .describe("Concrete test cases the author should add before merging (0-6 items)."),
});
export type LeadReview = z.infer<typeof LeadReview>;

/** A single-agent baseline used by the eval harness to compare against the council. */
export const SoloReview = z.object({
  findings: z.array(Finding),
  summary: z.string(),
});
export type SoloReview = z.infer<typeof SoloReview>;
