// Explicitly loaded by the user, with immutable trusted configuration.
// This example uses Pi's nested tool execution API, not a new workflow runner.
import { readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { Type } from "typebox";
import { deliverOnce, validateModels } from "./driver.mjs";
import { inspectCandidate, verifyCandidate } from "./verify.mjs";

export default function deliveryExtension(pi) {
  pi.registerFlag("delivery-config", {
    description: "Trusted delivery JSON configuration file",
    type: "string",
  });
  const script = readFileSync(
    new URL("../deliver.mjs", import.meta.url),
    "utf8",
  );
  let config;
  let configError = "Delivery config has not been loaded.";
  let busy = false;
  pi.on("session_start", (_event, ctx) => {
    config = undefined;
    try {
      const file = pi.getFlag("delivery-config");
      if (
        typeof file !== "string" ||
        !file ||
        ctx.isProjectTrusted?.() !== true
      )
        throw new Error(
          "Load the extension in a trusted project with --delivery-config.",
        );
      const raw = JSON.parse(readFileSync(resolve(file), "utf8"));
      if (
        typeof raw.cwd !== "string" ||
        !isAbsolute(raw.cwd) ||
        resolve(raw.cwd) !== resolve(ctx.cwd) ||
        !Array.isArray(raw.check) ||
        !raw.check.length ||
        !raw.check.every((value) => typeof value === "string") ||
        !raw.check[0]
      )
        throw new Error(
          "Delivery config must explicitly bind the current checkout and a check argv.",
        );
      const models = validateModels(
        ctx.modelRegistry,
        raw.workerModel,
        raw.reviewerModel,
      );
      config = {
        cwd: resolve(raw.cwd),
        check: Object.freeze([...raw.check]),
        models: Object.freeze(models),
      };
    } catch (error) {
      configError = error instanceof Error ? error.message : String(error);
    }
  });
  pi.registerTool({
    name: "verified_delivery",
    label: "Verified delivery",
    description:
      "Run the trusted configured delivery workflow once, including actual checks and independent review.",
    parameters: Type.Object({ task: Type.String({ minLength: 1 }) }),
    async execute(_id, { task }, signal, onUpdate, ctx) {
      const reply = (result) => ({
        content: [{ type: "text", text: JSON.stringify(result) }],
        details: result,
      });
      if (busy)
        return reply({
          status: "needs-human",
          reason: "Delivery already running.",
        });
      if (
        !config ||
        ctx.isProjectTrusted?.() !== true ||
        typeof ctx.executeTool !== "function" ||
        resolve(ctx.cwd) !== config.cwd
      )
        return reply({
          status: "needs-human",
          reason: config
            ? "Trusted checkout or Pi nested-tool support unavailable."
            : configError,
        });
      // Snapshot host-selected configuration before dispatch.
      const { cwd, check, models } = config;
      busy = true;
      try {
        validateModels(ctx.modelRegistry, models.worker, models.reviewer);
        const result = await deliverOnce({
          task,
          models,
          signal,
          inspectCandidate: () => inspectCandidate(cwd),
          verify: () => verifyCandidate(cwd, check[0], check.slice(1), signal),
          runStage: async (args) => {
            const outcome = await ctx.executeTool(
              "workflow",
              { script, args, async: false },
              { signal, onUpdate },
            );
            if (outcome.isError || outcome.result.details?.status !== "done")
              return {
                status: "failed",
                reason: "Workflow stage could not complete.",
              };
            const text = outcome.result.content[0]?.text;
            const boundary =
              typeof text === "string" ? text.indexOf("\n\n") : -1;
            if (boundary < 0) return null;
            return JSON.parse(text.slice(boundary + 2));
          },
        });
        return reply(result);
      } catch (error) {
        return reply({
          status: "needs-human",
          reason: error instanceof Error ? error.message : String(error),
        });
      } finally {
        busy = false;
      }
    },
  });
}
