import type {
  ClassifierContext,
  ClassifierResult,
} from "@earendil-works/pi-ai";
import type {
  ExtensionToolContext,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { parentBranchEntries } from "../src/session-scope";
import { buildSystemOneChoicePayload } from "../src/system-one-choice";

declare const ctx: ExtensionToolContext;
const branch: readonly SessionEntry[] = parentBranchEntries(ctx);
// @ts-expect-error A tool must not mutate Pi's branch through the routing reader.
parentBranchEntries(ctx).pop();
// @ts-expect-error A job identifier is not a session manager.
parentBranchEntries({ sessionManager: "job" });
void branch;

const payload = buildSystemOneChoicePayload(
  { task: "Review", candidates: [] },
  [],
);
const question: "choice" = payload.questions.route.type;
const context: ClassifierContext = payload;
// @ts-expect-error A routing question cannot be changed to a boolean question.
payload.questions.route.type = "bool";
// @ts-expect-error Classifier-safe candidate metadata does not expose the child ID.
payload.state.candidates[0]?.childId;
const model = ctx.modelRegistry.findOfType("classifier", "provider", "id");
if (model) {
  const result: Promise<ClassifierResult> = ctx.modelRegistry.classify(
    model,
    context,
  );
  void result;
}
void question;
