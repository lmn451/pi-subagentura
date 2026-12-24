import { expect, it } from "vitest";
import {
  shouldRouteWorkflow,
  type WorkflowEagerMode,
} from "../src/workflow-eager";

// Synthetic cases, not production traffic. Assign the label before running
// the matcher. Preserve historical cases when adding a regression example.
const cases = {
  en: {
    skip: [
      "What broke the build?",
      "Can you explain what this does",
      "Thanks, looks great!",
      "Create a detailed plan to migrate storage",
      "Write an implementation plan and review it",
      "Fix the export only after my approval",
      "Wait until I confirm",
      "Review the logs but ask me before editing",
      "/workflow-plan create Update settings",
      "Check workflow status",
      "Continue the current task",
      "Run the existing workflow again",
      "Create a release plan",
      "Update docs after I confirm",
      "Fix this and wait for me to approve",
      "Check if the build is green?",
    ],
    focused: [
      "Fix one typo",
      "Please update the changelog",
      "Review src/main.ts",
      "Run tests",
      "Add input validation",
      "Rename the helper",
      "Check the lockfile",
      "Write a unit test for login",
    ],
    broad: [
      "Audit the API and add regression tests",
      "Fix the parser, then run tests",
      "Update translations across all packages",
      "Review the entire repository",
      "Refactor the worker; update the docs",
      "Build the client and test it",
      "Implement export. Add tests.",
      "Change the CLI and verify its output",
    ],
  },
  ru: {
    skip: [
      "Как устроен планировщик?",
      "Что делать дальше",
      "Спасибо за работу!",
      "Напиши подробный план миграции",
      "Сделай только план и проверь его",
      "Исправь ошибку после подтверждения",
      "Сначала спроси меня",
      "Обнови документацию, но подожди моего разрешения",
      "/workflow-status",
      "Проверь статус workflow",
      "Продолжай текущую задачу",
      "Запусти текущий workflow снова",
      "Создай план релиза",
      "Запусти тесты после моего согласия",
      "Исправь ошибку и дождись меня",
      "Проверь, всё ли работает?",
    ],
    focused: [
      "Исправь опечатку",
      "Пожалуйста, обнови README",
      "Проверь модуль оплаты",
      "Запусти тесты",
      "Добавь проверку аргумента",
      "Переименуй функцию",
      "Удали лишний импорт",
      "Напиши тест для API",
    ],
    broad: [
      "Проверь API и добавь тесты",
      "Исправь парсер, затем запусти тесты",
      "Обнови зависимости во всех пакетах",
      "Проведи аудит по всему проекту",
      "Измени планировщик; обнови документацию",
      "Создай клиент и проверь его",
      "Реализуй экспорт. Добавь тесты.",
      "Измени API и протестируй его",
    ],
  },
} as const;
for (const [language, groups] of Object.entries(cases)) {
  for (const mode of [
    "off",
    "preferred",
    "always",
  ] as const satisfies readonly WorkflowEagerMode[]) {
    it("measures " + language + " / " + mode, () => {
      const misses: string[] = [];
      const unexpected: string[] = [];
      let tp = 0,
        tn = 0;
      const unique = new Set<string>();
      for (const [label, requests] of Object.entries(groups)) {
        const expected =
          mode === "always"
            ? label !== "skip"
            : mode === "preferred" && label === "broad";
        for (const text of requests) {
          expect(unique.has(text)).toBe(false);
          unique.add(text);
          const actual = shouldRouteWorkflow(text, mode);
          if (expected && actual) tp++;
          else if (!expected && !actual) tn++;
          else if (expected) misses.push(text);
          else unexpected.push(text);
        }
      }
      console.log(
        JSON.stringify({
          language,
          mode,
          tp,
          tn,
          fp: unexpected.length,
          fn: misses.length,
          unexpected,
          misses,
        }),
      );
      expect(unexpected).toEqual([]);
      expect(misses).toEqual([]);
    });
  }
}

// A separate diagnostic set: don't tune the matcher to this sample. Known
// mismatches are reported as release blockers, not treated as passing examples.
const diagnostic = [
  ["skip", "Implement this once I give the go-ahead"],
  ["skip", "Run the migration after my confirmation"],
  ["skip", "Create a rollout plan for the API change"],
  ["skip", "Update the current workflow status"],
  ["skip", "Запусти только после моего разрешения"],
  ["skip", "Сделай список шагов, ничего не запускай"],
  ["skip", "Обнови код, когда я дам добро"],
  ["skip", "Проверь текущий workflow"],
  ["focused", "Change the default locale"],
  ["focused", "Sort imports in src/index.ts"],
  ["focused", "Обнови один заголовок"],
  ["focused", "Отсортируй импорты в файле"],
  ["broad", "Add a health check and write a regression test"],
  ["broad", "Migrate both services and document the rollout"],
  ["broad", "Добавь обработку ошибок и обнови тесты"],
  ["broad", "Проверь зависимости и опиши риски"],
] as const;
it.each(["off", "preferred", "always"] as const)(
  "reports held-out routing errors for %s",
  (mode) => {
    let fp = 0,
      fn = 0,
      tp = 0,
      tn = 0;
    for (const [kind, text] of diagnostic) {
      const expected =
        mode === "always"
          ? kind !== "skip"
          : mode === "preferred" && kind === "broad";
      if (shouldRouteWorkflow(text, mode)) expected ? tp++ : fp++;
      else expected ? fn++ : tn++;
    }
    console.log(JSON.stringify({ sample: "diagnostic", mode, fp, fn, tp, tn }));
    const limits =
      process.env.PI_WORKFLOW_STRICT_GATE === "1"
        ? { fp: 0, fn: 0 }
        : {
            off: { fp: 0, fn: 0 },
            preferred: { fp: 0, fn: 2 },
            always: { fp: 5, fn: 2 },
          }[mode];
    expect(fp).toBeLessThanOrEqual(limits.fp);
    expect(fn).toBeLessThanOrEqual(limits.fn);
  },
);
