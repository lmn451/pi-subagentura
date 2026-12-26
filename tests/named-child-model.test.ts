import { afterEach, expect, it, vi } from "vitest";
import { artifactPath, readEvents } from "../src/artifact";
import {
  createPiSessionHarness,
  withIsolatedPiRuntime,
} from "./helpers/pi-session-harness";
import { clearSessionScopes } from "../src/session-scope";

afterEach(() => {
  vi.unstubAllEnvs();
  clearSessionScopes();
});

it.each(["subagentura-faux/faux", "subagentura-faux/faux-model"])(
  "checks the initial interactive model against %s before calling the provider",
  async (expected) => {
    await withIsolatedPiRuntime(async ({ cwd }) => {
      const art = artifactPath(cwd, "child");
      vi.stubEnv("PI_SUBAGENTURA_EXPECTED_MODEL", expected);
      const harness = await createPiSessionHarness(cwd, {
        childArtifactDir: art.dir,
        extensionRoot: new URL("..", import.meta.url).pathname,
      });
      try {
        const prompt = harness.session.prompt("review");
        await vi.waitFor(() =>
          expect(
            harness.contexts.length ||
              readEvents(art).some((e) => e.type === "completion"),
          ).toBeTruthy(),
        );
        if (harness.contexts.length) harness.completeNext();
        await prompt;
        await harness.session.waitForIdle();
        if (expected.endsWith("/faux")) {
          expect(harness.contexts).toHaveLength(0);
          expect(readEvents(art)).toContainEqual(
            expect.objectContaining({
              type: "completion",
              outcome: "error",
              errorMessage: expect.stringMatching(/model/i),
            }),
          );
        } else expect(harness.requestedModels).toEqual([expected]);
      } finally {
        harness.dispose();
      }
    });
  },
);
