export const FUSION_PROVIDER = "fusion";
export const FUSION_MODEL_ID = "fusion-auto";
export const FUSION_MODEL_NAME = "Auto";

export type Ref = { provider: string; id: string };
export type Workflow = "single" | "cascade" | "critique";
export type Tier = "fast" | "strong";
export type FusionEffort = "standard" | "high" | "max";
export type Route = { workflow: Workflow; tier: Tier };
export type Outcome = "accepted" | "revised" | "skipped" | "degraded" | "error";
export type RouteSignal =
  | "straightforward"
  | "complex"
  | "fast-draft"
  | "review-risk";

export const routeSignals: RouteSignal[] = [
  "straightforward",
  "complex",
  "fast-draft",
  "review-risk",
];

export type Config = {
  router: Ref;
  fast: Ref;
  strong: Ref;
  judge: Ref;
  critics: Ref[];
  defaultAuthor: Tier;
  timeoutMs: number;
  reviewEvidence?: { includeUntracked?: boolean };
  budget?: {
    /** Maximum optional reviewer calls; Critique needs at least two. */
    maxReviewerCalls?: number;
    /** Soft USD threshold checked before review, never interrupts the author. */
    maxTaskCostUsd?: number;
    /** Total wall-clock limit for one review round. */
    maxReviewMs?: number;
  };
};

export type State = {
  task: number;
  request: string;
  effort: FusionEffort;
  workflow: Workflow;
  tier: Tier;
  phase: "draft" | "revision" | "done";
  author: Ref;
  reviewerLimit?: number;
  routingCostUsd?: number;
  reviewCostUsd?: number;
  budgetNote?: string;
  routeReason?: string;
  outcome?: Outcome;
  outcomeNote?: string;
};

export type PhaseUpdate = {
  task: number;
  phase: State["phase"];
  author: Ref;
  outcome?: Outcome;
  note?: string;
  reviewCostUsd?: number;
};

export type Transition = {
  phase: "done" | "revision";
  author: Ref;
  feedback?: string;
  note: string;
  outcome?: Outcome;
  reviewCostUsd?: number;
  findingsList?: string[];
  failuresList?: string[];
};

export type ReviseDetails = {
  workflow: Exclude<Workflow, "single">;
  effort: FusionEffort;
  author: Ref;
  authorLabel?: string;
  reviewerCount: number;
  findings: string[];
  failures: string[];
};
