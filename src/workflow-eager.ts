import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  isSessionOwnerLive,
  sessionOwner,
  type SessionScope,
} from "./session-scope";
import { workflowJobsForOwner } from "./workflow-jobs";
import { validateWorkflowPlan, type WorkflowPlan } from "./workflow-plan";

export type WorkflowEagerMode = "off" | "preferred" | "always";
function modeFor(pi: ExtensionAPI): WorkflowEagerMode {
  const mode = pi.getFlag?.("workflow-eager");
  if (mode === undefined || mode === false || mode === "off") return "off";
  if (mode === "preferred" || mode === "always") return mode;
  throw new Error(
    "Invalid --workflow-eager. Expected off, preferred or always.",
  );
}
// Prefer a missed route over executing an ambiguous instruction. Never split
// user text into independent commands: preserve dependencies and constraints.
const action =
  /^(?:(?:please|пожалуйста)[, ]+)?(?:add|implement|build|create|fix|write|refactor|update|review|audit|test|run|migrate|remove|change|deploy|check|sort|document|rename|verify|investigate|analyze|добавь|реализуй|создай|сделай|исправь|напиши|проверь|обнови|удали|запусти|измени|проведи|разработай|отсортируй|опиши|переименуй|протестируй|перенеси|отрефактори|собери)(?=\s)/iu;
// Conditional permission is not an instruction to start. Prefer the parent
// when a condition is unclear, even for an otherwise eligible compound task.
const conditional =
  /\b(?:once|until|unless|after|when|if) (?:I|we|you|my|your|our)\b|\b(?:approval|confirmation|permission|go-ahead|sign-off)\b|(?:когда|пока|если) (?:я|мы|вы|ты) |(?:не (?:запускай|выполняй|приступай|начинай)|только после|сначала согласуй|после согласования)/iu;
const planning =
  /^(?:create|write|make|build) (?:[\p{L}-]+ ){0,4}(?:plan|proposal|outline|checklist)\b|^(?:составь|напиши|создай|сделай|собери) (?:[а-яё-]+ ){0,4}(?:план|список шагов|предложение)(?:\s|[.,!]|$)/iu;
const exclude =
  /\?|\b(?:plan only|only plan|just plan|without (?:editing|changes|implementation)|wait|ask me|pending approval|after (?:I|we|you) (?:approve|confirm)|after (?:my |your |our )?approval|only after|once approved|until I|confirm first|before you start|plan first|do not|don't|no changes|no code|workflow status)\b|только план|без изменений|не меняй|не делай|спроси меня|дождись|подожди|после (?:моего |вашего |нашего )?(?:согласия|разрешения|подтверждения|одобрения)|сначала план|статус (?:процесса|workflow)/iu;
// Recognize follow-up work only after a primary instruction. A conjunction
// by itself can join two words in a single target (e.g. a field label).
const followUp =
  /^(?:persist|connect|integrate|configure|сохраняй|сохрани|подключи|настрой|интегрируй|задокументируй)(?=\s)/iu;
const additionalDeliverable =
  /^(?:(?:(?:unit|integration|migration|regression|email|api|end-to-end) )?(?:tests|verification|authentication|documentation)(?=[.!]|$| (?:to|for|in|on|across)\b)|(?:тесты|подтверждение|аутентификацию|документацию)(?=\s|[.!]|$))/iu;
const creation =
  /^(?:add|create|build|implement|добавь|создай|реализуй|собери)\s/iu;
export function shouldRouteWorkflow(text: string, mode: WorkflowEagerMode) {
  if (mode === "off") return false;
  const input = text
    .trim()
    .replace(/^(?:please|пожалуйста)[, ]+/iu, "")
    .replace(/[ \t]+/g, " ");
  if (
    !action.test(input) ||
    exclude.test(input) ||
    conditional.test(input) ||
    planning.test(input) ||
    /^(?:run|restart|check|update|review) (?:the )?(?:(?:existing|current|active|previous) )?workflow\b|^(?:запусти|проверь|обнови) (?:(?:текущий|существующий|активный|предыдущий) )?(?:workflow\b|воркфлоу)/iu.test(
      input,
    )
  )
    return false;
  if (mode === "always") return true;
  const parts = input.split(
    /(?:[,;.]?\s+(?:and then|and|then|и затем|и|затем|потом)\s+|[;\n]+|[.,]\s+)/iu,
  );
  return (
    parts
      .slice(1)
      .some((part) => action.test(part.trim()) || followUp.test(part.trim())) ||
    (creation.test(input) &&
      input
        .split(/\s+(?:and|и)\s+/iu)
        .slice(1)
        .some((part) => additionalDeliverable.test(part))) ||
    /\b(?:across (?:all|multiple)|end-to-end|in parallel|entire repository)\b|по всему проекту|параллельно|во всех пакетах/iu.test(
      input,
    )
  );
}
export function planForTask(text: string): WorkflowPlan {
  const prompt = text.trim();
  if (!prompt) throw new Error("A workflow task is required.");
  return validateWorkflowPlan({
    name: "requested-work",
    phases: [
      {
        title: "Execute request",
        mode: "sequence",
        tasks: [{ id: "request", prompt, isolation: "in-process" }],
      },
    ],
  });
}
type Launch = (
  input: { checkpointId: string; plan: WorkflowPlan; async: true },
  ctx: ExtensionContext,
) => Promise<{ details: unknown; isError?: boolean }>;
export function registerWorkflowEager(
  pi: ExtensionAPI,
  scope: SessionScope,
  launch: Launch,
  isChild: () => boolean,
) {
  const active = () =>
    workflowJobsForOwner(sessionOwner(scope)).some(
      (job) => job.status === "running",
    );
  function assertCurrent(ctx: ExtensionContext, policyOnly = false) {
    const sid = ctx.sessionManager?.getSessionId?.();
    if (
      !isSessionOwnerLive(sessionOwner(scope)) ||
      scope.workflowAdmissionClosed ||
      scope.lineageMode === "child" ||
      isChild() ||
      !sid ||
      scope.sessionManager?.getSessionId?.() !== sid ||
      !scope.cwd ||
      realpathSync(ctx.cwd) !== realpathSync(scope.cwd)
    )
      throw new Error("Not the active parent session and directory.");
    if (
      !policyOnly &&
      (typeof pi.getActiveTools !== "function" ||
        !pi.getActiveTools().includes("workflow"))
    )
      throw new Error("The workflow tool is disabled.");
  }
  const notify = (
    ctx: ExtensionContext,
    text: string,
    level: "error" | "info",
  ) => {
    try {
      ctx.ui.notify(text, level);
    } catch {
      /* A notification failure cannot undo dispatch. */
    }
  };
  async function start(text: string, ctx: ExtensionContext) {
    const owner = sessionOwner(scope);
    const sessionId = scope.sessionManager?.getSessionId?.();
    const current = () =>
      isSessionOwnerLive(owner) &&
      scope.generation === owner.generation &&
      scope.sessionManager?.getSessionId?.() === sessionId;
    try {
      assertCurrent(ctx);
      const checkpointId = "request-" + randomUUID();
      const plan = planForTask(text);
      const result = await launch({ checkpointId, plan, async: true }, ctx);
      if (!current()) return;
      const details = result.details as {
        status?: string;
        error?: string;
        workflowId?: string;
        durableId?: string;
      };
      if (
        result.isError ||
        details?.status !== "started" ||
        !details.workflowId ||
        details.durableId !== "checkpoint:" + checkpointId
      )
        throw new Error(details?.error ?? "routing_unconfirmed");
      const content =
        "Workflow started: " +
        details.workflowId +
        ". Recovery ID: " +
        details.durableId;
      try {
        pi.sendMessage({
          customType: "workflow-route",
          display: true,
          content,
          details: {
            durableId: details.durableId,
            workflowId: details.workflowId,
          },
        });
      } catch {
        notify(ctx, content, "info");
      }
    } catch (error) {
      if (current())
        notify(
          ctx,
          (error instanceof Error ? error.message : String(error)) +
            " Try /workflow-plan create <task>.",
          "error",
        );
    }
  }
  // On hosts without active-tool inspection, never call the tool directly.
  // Observe only this registration's accepted launch for the exact proposal.
  let pending:
    | {
        sessionId: string;
        cwd: string;
        owner: ReturnType<typeof sessionOwner>;
        checkpointId: string;
        planHash: string;
        promptHash: string;
        requested: boolean;
        observed: boolean;
      }
    | undefined;
  const fingerprint = (value: string) =>
    createHash("sha256").update(value).digest("hex");
  function sameTurn(ctx: ExtensionContext) {
    try {
      return (
        !!pending &&
        !!ctx?.cwd &&
        !!scope.cwd &&
        pending.cwd === realpathSync(ctx.cwd) &&
        pending.cwd === realpathSync(scope.cwd) &&
        !isChild() &&
        scope.lineageMode !== "child" &&
        isSessionOwnerLive(pending.owner) &&
        pending.owner.generation === scope.generation &&
        pending.sessionId === ctx?.sessionManager?.getSessionId?.() &&
        scope.sessionManager?.getSessionId?.() === pending.sessionId &&
        !scope.workflowAdmissionClosed
      );
    } catch {
      return false;
    }
  }
  // A receipt check after dispatch is too late to prevent the model from
  // executing a template or changed request under this turn's reserved ID.
  function checkProposal(
    checkpointId: string | undefined,
    plan: WorkflowPlan | undefined,
    background: boolean,
    ctx: ExtensionContext,
  ) {
    if (!pending || pending.checkpointId !== checkpointId) return;
    if (
      !pending.requested ||
      !background ||
      pending.observed ||
      !sameTurn(ctx) ||
      !plan ||
      pending.planHash !== fingerprint(JSON.stringify(plan))
    )
      throw new Error(
        "routing_unconfirmed: expected the original background plan once in the current session.",
      );
  }
  function observe(
    checkpointId: string,
    plan: WorkflowPlan,
    ctx: ExtensionContext,
  ) {
    if (
      pending?.requested &&
      pending.checkpointId === checkpointId &&
      sameTurn(ctx) &&
      pending.planHash === fingerprint(JSON.stringify(plan))
    )
      pending.observed = true;
  }
  if (typeof pi.on !== "function") return { start, observe, checkProposal };
  pi.on("before_agent_start", (event, ctx) => {
    if (!pending || pending.requested) return;
    if (
      !sameTurn(ctx) ||
      !("prompt" in event) ||
      fingerprint(event.prompt) !== pending.promptHash ||
      active()
    ) {
      pending = undefined;
      return;
    }
    pending.requested = true;
    const { checkpointId } = pending;
    const plan = planForTask("<original user request>");
    return {
      systemPrompt:
        event.systemPrompt +
        "\n\nFor this turn only, call workflow once with these JSON arguments. Replace the prompt placeholder with the full original user request, trimmed. Do not perform the work separately. If unavailable, report the reason.\n" +
        JSON.stringify({ checkpointId, plan, async: true }),
    };
  });
  pi.on("agent_settled", (_event, ctx) => {
    if (!pending) return;
    const receipt = pending;
    const report = sameTurn(ctx);
    pending = undefined;
    if (!report) return;
    if (receipt.observed)
      notify(
        ctx,
        "routing_observed: checkpoint:" + receipt.checkpointId,
        "info",
      );
    else
      notify(
        ctx,
        "routing_unconfirmed: no matching durable workflow launch observed. Check status before using /workflow-plan create <task>.",
        "error",
      );
  });
  pi.on("input", async (event, ctx) => {
    if (pending && (!pending.requested || !sameTurn(ctx))) pending = undefined;
    if (
      event.source !== "interactive" ||
      event.images?.length ||
      !ctx.hasUI ||
      !event.text?.trim() ||
      event.text.trimStart().startsWith("/") ||
      scope.lineageMode === "child" ||
      isChild()
    )
      return;
    try {
      const mode = modeFor(pi);
      if (
        !shouldRouteWorkflow(event.text, mode) ||
        active() ||
        ctx.isIdle?.() === false
      )
        return;
      if (typeof pi.getActiveTools !== "function") {
        assertCurrent(ctx, true);
        pending = {
          owner: sessionOwner(scope),
          cwd: realpathSync(ctx.cwd),
          sessionId: ctx.sessionManager.getSessionId(),
          checkpointId: "request-" + randomUUID(),
          promptHash: fingerprint(event.text),
          planHash: fingerprint(JSON.stringify(planForTask(event.text))),
          requested: false,
          observed: false,
        };
        return;
      }
      await start(event.text, ctx);
    } catch (error) {
      notify(
        ctx,
        (error instanceof Error ? error.message : String(error)) +
          " Try /workflow-plan create <task>.",
        "error",
      );
    }
    return { action: "handled" };
  });
  return { start, observe, checkProposal };
}
