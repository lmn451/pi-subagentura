---
title: "Documentation Index"
keywords:
  [
    docs,
    index,
    workflows,
    architecture,
    testing,
    publishing,
    runtime,
    codemode,
    sub-agent-results,
    orca,
    rex,
    jev,
    openai-decisions,
    artifact-ownership,
  ]
---

# Documentation

Reference docs for the pi-subagentura project. The `docs/` directory is
maintained in this repository and is the documentation source of truth;
[`pi-docs`](https://github.com/lmn451/pi-docs) indexes these files for its
published injector.

| Doc                                                                                     | Purpose                                                                             |
| --------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| [README.md](../README.md)                                                               | Installation, configuration, tools, and user-facing behavior                        |
| [Two Pi sessions in one checkout][two-pi-sessions]                                      | Compare parent modes and collect child results from the correct session             |
| [Host-aware interactive delegation](../README.md#host-aware-interactive-agent-spawning) | Conditional parent-only Orca/Agterm/Rex guidance and native mux boundary            |
| [architecture.md](../architecture.md)                                                   | Runtime boundaries, ownership, completion, and persistence contracts                |
| [CONTRIBUTING.md](../CONTRIBUTING.md)                                                   | Development checks, CI, and contribution guidelines                                 |
| [testing.md](./testing.md)                                                              | Testing checklist for ambient host state                                            |
| [bun.md](./bun.md)                                                                      | JavaScript runtime and package manager conventions                                  |
| [publish.md](./publish.md)                                                              | Release PR, tagging, OIDC publishing, verification, and recovery                    |
| [terminal-e2e.md](./terminal-e2e.md)                                                    | Terminal E2E harness, determinism rules, and recording tools                        |
| [telemetry.md](./telemetry.md)                                                          | Telemetry contract, privacy, and PostHog report definitions                         |
| [rex-multiplexer.md](./rex-multiplexer.md)                                              | Rex backend selection, capabilities, and CLI contract                               |
| [workflows.md](./workflows.md)                                                          | Workflow execution and bundled script usage                                         |
| [codemode-subagent-results.md](./codemode-subagent-results.md)                          | Opt-in bounded summary and comparison of selected sub-agent results                 |
| [jev-routing.md](./jev-routing.md)                                                      | Jev/OpenAI Decisions classifier setup, live-owner selection, and payload disclosure |
| [interactive-subagent-test-isolation.md](./interactive-subagent-test-isolation.md)      | Isolating test sessions, artifacts, environment, and terminal adapters              |
| [ownership.md](./ownership.md)                                                          | Interactive child artifact identity, completion investigation, and ownership limits |
| [protocol-v1-compatibility.md](./protocol-v1-compatibility.md)                          | Protocol-v1 compatibility removal status and user-data behavior                     |

[two-pi-sessions]: ../FLOWS.md#run-two-independent-pi-sessions-in-one-checkout

## Known limitations

The lineage bootstrap for recursive child spawning expires 60 seconds after the parent creates it. The child can keep using its current artifact, but it cannot recursively spawn interactive children without valid lineage context. The separate artifact-ownership credential does not expire by clock. See [ownership.md](./ownership.md) for launch and error behavior.

## Workflow scripts in `examples/workflows/`

These are `.mjs` workflow files under `examples/workflows/` invoked via the `workflow` tool:

```
skill-to-workflow.mjs               Generic: Pi skill → workflow script
package-to-skill.mjs                Generic: Pi package source → pure skill
ralplan-consensus.mjs               pi-ralplan consensus pipeline
ralplan-occ.mjs                     oh-my-claudecode RALPLAN with gate + deliberate mode
ralplan-from-skill.mjs               Demo output of skill-to-workflow
```

The RALPLAN workflow files above are independent examples. To create a skill from a Pi package, run `package-to-skill.mjs` with the source package and a target directory as shown in [workflows.md](./workflows.md).

See [workflows.md](./workflows.md) for current workflow behavior and script guidance.

## Doc injection

The separately published `pi-docs` injector indexes this directory. Keep each document’s YAML frontmatter `title` and `keywords` aligned with its current content so the relevant guidance can be found.
