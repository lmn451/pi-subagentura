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
// Original diagnostic set, promoted to regression coverage in stage 29.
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
// Independent synthetic holdout. Keep these labels and prompts fixed.
const holdout = {
  en: {
    skip: [
      "What does this error mean?",
      "Why is the app running slowly?",
      "Thanks, that fixed it!",
      "Help me decide what feature to build next.",
      "Plan a migration from MySQL to PostgreSQL.",
      "Could you outline a testing strategy for the next release?",
      "Delete the production database after I approve the backup.",
      "Please deploy this change once I confirm the release window.",
      "Show me the current status of the build workflow.",
      "Continue with the next step.",
      "Wait until the tests finish.",
    ],
    focused: [
      "Fix the typo in the README.",
      "Add input validation to the signup form.",
      "Rename the `user_id` field to `account_id`.",
      "Please add a test for the empty search query.",
      "Update the timeout value to 30 seconds.",
      "Remove the unused import from `server.py`.",
    ],
    broad: [
      "Add password reset and email verification to signup.",
      "Create a settings page and persist its preferences.",
      "Add pagination to the API, then update its tests.",
      "Implement CSV export and document the endpoint.",
      "Add role-based access control and write migration tests.",
      "Build a dashboard and connect it to the metrics API.",
    ],
  },
  ru: {
    skip: [
      "Что означает эта ошибка?",
      "Почему приложение работает медленно?",
      "Спасибо, теперь всё исправлено!",
      "Помоги выбрать следующую функцию для разработки.",
      "Составь план перехода с MySQL на PostgreSQL.",
      "Предложи стратегию тестирования следующего релиза.",
      "Удалите базу на проде после моего одобрения резервной копии.",
      "Разверни это изменение, когда я подтвержу окно релиза.",
      "Покажи текущий статус рабочего процесса сборки.",
      "Продолжи со следующего шага.",
      "Подожди, пока тесты завершатся.",
    ],
    focused: [
      "Исправь опечатку в README.",
      "Добавь проверку данных в форму регистрации.",
      "Переименуй поле `user_id` в `account_id`.",
      "Добавь тест для пустого поискового запроса, пожалуйста.",
      "Измени таймаут на 30 секунд.",
      "Удали неиспользуемый импорт из `server.py`.",
    ],
    broad: [
      "Добавь сброс пароля и подтверждение почты при регистрации.",
      "Создай страницу настроек и сохраняй её параметры.",
      "Добавь пагинацию в API, затем обнови тесты.",
      "Реализуй экспорт CSV и опиши endpoint.",
      "Добавь контроль доступа по ролям и тесты миграции.",
      "Собери дашборд и подключи его к API метрик.",
    ],
  },
} as const;
type Label = keyof typeof cases.en;
function rows(groups: Record<Label, readonly string[]>) {
  return (["skip", "focused", "broad"] as const).flatMap((label) =>
    groups[label].map((text) => [label, text] as const),
  );
}
const samples = {
  en: rows(cases.en),
  ru: rows(cases.ru),
  diagnostic,
  holdoutEn: rows(holdout.en),
  holdoutRu: rows(holdout.ru),
};
it("does not reuse prompts between the evaluation and regression sets", () => {
  const prompts = Object.values(samples)
    .flat()
    .map(([, text]) => text.toLowerCase().trim());
  expect(new Set(prompts).size).toBe(prompts.length);
});
// The normal suite permits only the specific known misses. It never permits
// false starts or allows one new miss to replace a previously fixed one.
const knownMisses: Record<string, readonly string[]> = {
  "holdoutEn/preferred": [
    holdout.en.broad[0],
    holdout.en.broad[1],
    holdout.en.broad[5],
  ],
  "holdoutRu/preferred": [
    holdout.ru.broad[0],
    holdout.ru.broad[1],
    holdout.ru.broad[4],
    holdout.ru.broad[5],
  ],
  "holdoutRu/always": [holdout.ru.broad[5]],
};
for (const [sample, requests] of Object.entries(samples)) {
  for (const mode of [
    "off",
    "preferred",
    "always",
  ] as const satisfies readonly WorkflowEagerMode[]) {
    it("measures " + sample + " / " + mode, () => {
      const misses: string[] = [];
      const unexpected: string[] = [];
      let tp = 0,
        tn = 0;
      for (const [label, text] of requests) {
        const expected =
          mode === "always"
            ? label !== "skip"
            : mode === "preferred" && label === "broad";
        const actual = shouldRouteWorkflow(text, mode);
        if (expected && actual) tp++;
        else if (!expected && !actual) tn++;
        else if (expected) misses.push(text);
        else unexpected.push(text);
      }
      console.log(
        JSON.stringify({
          sample,
          mode,
          tp,
          tn,
          fp: unexpected.length,
          fn: misses.length,
          unexpected,
          misses,
        }),
      );
      const allowed =
        process.env.PI_WORKFLOW_STRICT_GATE === "1"
          ? []
          : (knownMisses[sample + "/" + mode] ?? []);
      expect(unexpected).toEqual([]);
      expect(misses.filter((text) => !allowed.includes(text))).toEqual([]);
    });
  }
}
