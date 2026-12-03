import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const childSessionMode = vi.hoisted(() => ({ enabled: false }));

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@earendil-works/pi-coding-agent")>();
  return {
    ...actual,
    createAgentSession: vi.fn(async (options) => {
      if (!childSessionMode.enabled) return actual.createAgentSession(options);
      const result = await actual.createAgentSession({
        cwd: options.cwd,
        sessionManager: actual.SessionManager.inMemory(),
        noTools: "all",
      });
      const message = {
        role: "assistant" as const,
        content: [{ type: "text" as const, text: "fixture child result" }],
        api: "faux",
        provider: "fixture-provider",
        model: "fixture-model",
        usage: {
          input: 11,
          output: 7,
          cacheRead: 2,
          cacheWrite: 1,
          totalTokens: 21,
          cost: {
            input: 0.1,
            output: 0.2,
            cacheRead: 0.03,
            cacheWrite: 0.04,
            total: 0.37,
          },
        },
        stopReason: "stop" as const,
        timestamp: Date.now(),
      };
      result.session.prompt = async () => {
        result.session.sessionManager.appendMessage(message);
        result.session.agent.state.messages.push(message);
      };
      return result;
    }),
  };
});

import {
  VERSION as PI_VERSION,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import {
  createPiSessionHarness,
  withIsolatedPiRuntime,
} from "./helpers/pi-session-harness";
import { startSubagentJob } from "../src/helpers";
import { createTestSessionScope } from "./session-scope-fixture";
import { clearSessionScopes, sessionOwner } from "../src/session-scope";

const roots: string[] = [];

afterEach(() => {
  childSessionMode.enabled = false;
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
  clearSessionScopes();
});

it("uses the bound Pi API to credit child usage in parent session stats, when supported", async () => {
  await withIsolatedPiRuntime(async ({ cwd }) => {
    const extensionRoot = mkdtempSync(join(tmpdir(), "parent-usage-sdk-"));
    roots.push(extensionRoot);
    let pi: ExtensionAPI | undefined;
    const harness = await createPiSessionHarness(cwd, {
      inlineExtensions: [
        (extensionApi) => {
          pi = extensionApi;
        },
      ],
      bindExtensionLifecycle: true,
      extensionRoot,
    });
    try {
      expect(pi).toBeDefined();
      const appendUsage = (pi as ExtensionAPI & { appendUsage?: unknown })
        .appendUsage;
      const supportsUsage = typeof appendUsage === "function";
      if (PI_VERSION === "1.2.0") expect(supportsUsage).toBe(false);
      if (PI_VERSION === "1.8.0") expect(supportsUsage).toBe(true);

      const scope = createTestSessionScope({
        pi: pi!,
        sessionManager: harness.sessionManager,
      });
      childSessionMode.enabled = true;
      const prepared = await startSubagentJob({
        task: "synthetic offline child task",
        persona: undefined,
        modelOverride: undefined,
        cwd,
        contextText: null,
        signal: undefined,
        onUpdate: undefined,
        defaultModel: undefined,
        owner: sessionOwner(scope),
      });
      expect(prepared.start()).toBe(true);
      const result = await prepared.jobPromise;
      childSessionMode.enabled = false;
      expect(result.isError).toBe(false);

      const stats = harness.session.getSessionStats();
      const entries = harness.sessionManager.getEntries();
      const usageEntries = entries.filter((entry) => entry.type === "usage");
      if (supportsUsage) {
        expect(usageEntries).toHaveLength(1);
        expect(usageEntries[0]).toMatchObject({
          type: "usage",
          kind: "subagent",
          provider: "fixture-provider",
          model: "fixture-model",
        });
        expect(
          usageEntries[0]?.type === "usage" && usageEntries[0].note,
        ).toMatch(/^pi-subagentura:/);
        expect(stats.tokens).toMatchObject({
          input: 11,
          output: 7,
          cacheRead: 2,
          cacheWrite: 1,
          total: 21,
        });
        expect(stats.cost).toBeCloseTo(0.37);
      } else {
        expect(usageEntries).toHaveLength(0);
        expect(stats.tokens).toMatchObject({
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          total: 0,
        });
        expect(stats.cost).toBe(0);
      }
      expect(stats.totalMessages).toBe(0);
      expect(harness.sessionManager.buildSessionContext().messages).toEqual([]);
    } finally {
      harness.dispose();
    }
  });
});
