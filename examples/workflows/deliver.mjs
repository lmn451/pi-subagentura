export const meta = {
  name: "deliver",
  description:
    "Implement and independently review one scoped change, with an external verification gate.",
  phases: [
    { title: "Triage" },
    { title: "Implement" },
    { title: "Review" },
    { title: "Fix" },
  ],
};

const input = typeof args === "string" ? JSON.parse(args) : (args ?? {});
const task = input.task;
if (typeof task !== "string" || !task.trim()) {
  return { status: "needs-human", reason: "Supply a scoped task." };
}
const isolation = input.isolation === "in-process" ? "in-process" : "process";
const profiles = { analyst: "analyst", worker: "worker", reviewer: "reviewer" };
const decisionSchema = {
  type: "object",
  properties: {
    verdict: { enum: ["PROCEED", "BLOCK"] },
    summary: { type: "string" },
  },
  required: ["verdict", "summary"],
};
const reviewSchema = {
  type: "object",
  properties: {
    verdict: { enum: ["PASS", "FAIL", "BLOCK"] },
    summary: { type: "string" },
  },
  required: ["verdict", "summary"],
};

if (input.stage === undefined || input.stage === "implement") {
  phase("Triage");
  const triage = await agent(
    "Assess scope and acceptance criteria. Do not edit. Task: " + task,
    {
      agent: profiles.analyst,
      isolation,
      schema: decisionSchema,
    },
  );
  if (triage?.verdict !== "PROCEED") {
    return {
      status: "needs-human",
      reason: triage?.summary ?? "Triage did not return a decision.",
    };
  }
  phase("Implement");
  const implementation = await agent(
    "Implement the scoped task in the disposable working branch. Commit the candidate locally. Do not push, merge or deploy. Task: " +
      task +
      "\nPlan: " +
      triage.summary,
    {
      agent: profiles.worker,
      isolation,
      ...(input.workerModel ? { model: input.workerModel } : {}),
    },
  );
  if (implementation === null)
    return { status: "failed", reason: "Implementation agent failed." };
  return {
    status: "needs-human",
    reason: "Verify the new candidate externally before review.",
    implementation,
    nextArgs: { task, stage: "review", attempt: 0 },
  };
}

if (
  !(input.stage === "review" && [0, 1].includes(input.attempt)) &&
  !(
    input.stage === "fix" &&
    input.attempt === 0 &&
    typeof input.summary === "string"
  )
) {
  return { status: "needs-human", reason: "Invalid review stage." };
}

// These fields come ONLY from the trusted caller/CI, not from any agent result.
// Matching them is a protocol check, not authentication of the test runner.
const { candidate, verification, previousCandidate } = input;
const sha = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/;
if (
  typeof candidate !== "string" ||
  !sha.test(candidate) ||
  (input.attempt === 1 &&
    (typeof previousCandidate !== "string" ||
      !sha.test(previousCandidate) ||
      candidate === previousCandidate)) ||
  verification?.candidate !== candidate ||
  typeof verification?.runId !== "string" ||
  !verification.runId.trim() ||
  verification?.status !== "finished" ||
  !Number.isSafeInteger(verification?.exitCode) ||
  verification.exitCode < 0
) {
  return {
    status: "needs-human",
    reason: "Missing, stale or unconfirmed external verification.",
  };
}
if (verification.exitCode !== 0) {
  return {
    status: "failed",
    reason: "External check failed.",
    candidate,
    verification,
  };
}

if (input.stage === "fix") {
  phase("Fix");
  const fix = await agent(
    "Fix the concrete review findings for candidate " +
      candidate +
      ". Commit the corrected candidate locally. Do not push, merge or deploy. Task: " +
      task +
      "\nReview: " +
      input.summary,
    {
      agent: profiles.worker,
      isolation,
      ...(input.workerModel ? { model: input.workerModel } : {}),
    },
  );
  if (fix === null)
    return { status: "failed", reason: "Fix agent failed.", candidate };
  return {
    status: "needs-human",
    reason: "Fix requires fresh external verification and a new review.",
    fix,
    nextArgs: {
      task,
      stage: "review",
      attempt: 1,
      previousCandidate: candidate,
    },
  };
}

phase("Review");
const review = await agent(
  "Independently review exactly candidate " +
    candidate +
    " against the task. Inspect the commit by SHA, not working-tree contents. Do not edit. Task: " +
    task,
  {
    agent: profiles.reviewer,
    isolation,
    schema: reviewSchema,
    ...(input.reviewerModel ? { model: input.reviewerModel } : {}),
  },
);
if (review?.verdict === "PASS") {
  return { status: "completed", candidate, verification, review };
}
if (review?.verdict !== "FAIL") {
  return {
    status: "needs-human",
    candidate,
    verification,
    reason: review?.summary ?? "Review was inconclusive.",
  };
}
if (input.attempt === 1) {
  return {
    status: "failed",
    candidate,
    verification,
    review,
    reason: "Fix budget exhausted.",
  };
}
return {
  status: "needs-human",
  reason: "Confirm the reviewed checkout is unchanged before the fix.",
  nextArgs: {
    task,
    stage: "fix",
    attempt: 0,
    candidate,
    verification,
    summary: review.summary,
  },
};
