// Trusted host-side adapter for the staged workflow; not loaded into its VM.
export function validateModels(registry, workerModel, reviewerModel) {
  const select = (value) => {
    if (typeof value !== "string" || !value.includes("/")) {
      throw new Error("Delivery models must be exact provider/id values.");
    }
    const matches = registry
      .getAll()
      .filter((model) => model.provider + "/" + model.id === value);
    if (matches.length !== 1)
      throw new Error("Unknown or ambiguous delivery model: " + value);
    return value;
  };
  const worker = select(workerModel);
  const reviewer = select(reviewerModel);
  if (worker === reviewer)
    throw new Error("Delivery requires distinct worker and reviewer models.");
  return { worker, reviewer };
}

export async function deliverOnce({
  task,
  models,
  runStage,
  inspectCandidate,
  verify,
  signal,
}) {
  const blocked = (reason) => ({ status: "needs-human", reason });
  const live = () => !signal?.aborted;
  const unchanged = (receipt) => {
    const current = inspectCandidate();
    return current.clean && current.candidate === receipt.candidate;
  };
  const initial = inspectCandidate();
  if (!live() || !initial.clean)
    return blocked("Start from a clean disposable checkout.");
  const base = {
    task,
    isolation: "in-process",
    workerModel: models.worker,
    reviewerModel: models.reviewer,
  };
  const implementation = await runStage(base);
  if (
    implementation?.nextArgs?.stage !== "review" ||
    implementation.nextArgs.attempt !== 0
  ) {
    return implementation?.status === "failed" ||
      implementation?.status === "needs-human"
      ? implementation
      : blocked("Implementation did not request verification.");
  }
  let previousCandidate = initial.candidate;
  for (let attempt = 0; attempt <= 1; attempt++) {
    if (!live()) return blocked("Delivery cancelled.");
    const current = inspectCandidate();
    if (
      !current.clean ||
      current.candidate === initial.candidate ||
      current.candidate === previousCandidate
    )
      return blocked("A new clean committed candidate is required.");
    const verification = await verify();
    if (
      !live() ||
      verification.status !== "finished" ||
      verification.candidate !== current.candidate ||
      !unchanged(verification)
    )
      return blocked(
        "Verification was unconfirmed or the checked candidate changed.",
      );
    if (
      !Number.isSafeInteger(verification.exitCode) ||
      verification.exitCode < 0
    )
      return blocked("Verification had no exit code.");
    if (verification.exitCode !== 0)
      return {
        status: "failed",
        reason: "External check failed.",
        verification,
      };

    const result = await runStage({
      ...base,
      stage: "review",
      attempt,
      candidate: verification.candidate,
      verification,
      ...(attempt === 1 ? { previousCandidate } : {}),
    });
    if (!live()) return blocked("Delivery cancelled.");
    if (!unchanged(verification))
      return blocked("The reviewed candidate changed after verification.");
    if (result?.status === "completed") {
      if (result.candidate !== verification.candidate)
        return blocked("The review does not match the verified candidate.");
      return { ...result, verification };
    }
    if (attempt !== 0 || result?.nextArgs?.stage !== "fix")
      return result ?? blocked("Review returned no result.");
    const fix = await runStage({
      ...base,
      stage: "fix",
      attempt,
      candidate: verification.candidate,
      verification,
      summary: result.nextArgs.summary,
    });
    if (fix?.nextArgs?.stage !== "review" || fix.nextArgs.attempt !== 1)
      return fix?.status === "failed"
        ? fix
        : blocked("Fix did not request verification.");
    previousCandidate = verification.candidate;
  }
  return blocked("Delivery ended without a verified result.");
}
