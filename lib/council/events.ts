import type { Category, LeadReview, SpecialistReport } from "./schemas";
import type { Usage } from "./models";

/** Events streamed to the UI (and logged by the MCP server) during a council run. */
export type CouncilEvent =
  | {
      type: "run_started";
      target: { title: string; source: string; url: string | null; author: string | null; headSha: string | null };
      files: { path: string; status: string; additions: number; deletions: number }[];
      skipped: { path: string; reason: string }[];
      truncated: boolean;
      specialists: { id: Category; name: string; mandate: string }[];
      models: { lead: string; specialist: string };
      quick: boolean;
    }
  | { type: "specialist_started"; id: Category; at: number }
  | { type: "specialist_activity"; id: Category; tool: string; detail: string; at: number }
  | { type: "specialist_turn"; id: Category; turn: number; note: string | null; at: number }
  | {
      type: "specialist_done";
      id: Category;
      report: SpecialistReport;
      usage: Usage;
      durationMs: number;
      repaired: boolean;
      at: number;
    }
  | { type: "specialist_failed"; id: Category; error: string; durationMs: number; at: number }
  | { type: "lead_started"; at: number }
  | { type: "lead_activity"; tool: string; detail: string; at: number }
  | { type: "lead_turn"; turn: number; note: string | null; at: number }
  | { type: "lead_done"; review: LeadReview; usage: Usage; durationMs: number; degraded: boolean; at: number }
  | { type: "done"; result: CouncilSummary; at: number }
  | { type: "error"; message: string; at: number };

export type SpecialistOutcome =
  | { status: "done"; report: SpecialistReport; usage: Usage; durationMs: number; repaired: boolean }
  | { status: "failed"; error: string; durationMs: number };

export type CouncilSummary = {
  target: { title: string; source: string; url: string | null };
  review: LeadReview;
  degraded: boolean;
  specialists: Record<Category, SpecialistOutcome>;
  usage: { specialists: Usage; lead: Usage; total: Usage };
  costUsd: number;
  durationMs: number;
  models: { lead: string; specialist: string };
  markdown: string;
};
