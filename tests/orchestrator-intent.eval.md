# Orchestratorv2 intent evaluation

Manual evaluation of the parent model, not a Vitest test or a classifier
benchmark. Compare the base and proposed prompts in fresh conversations with
the same model, settings and tools. Record the model version, flags and tool
calls. Give the model only the dialogue and simulated tool results, not the
expected behavior. Do not launch real workers.

Use complete native lists with live, authorized owners for the responsibilities
specified below. Run without advice and with required advice. For clear work,
check for a fresh list first and all required assessments. Unless a case says
otherwise, simulate an exact match if one exists and a new-child
recommendation if none exists.

Score each applicable stage separately. Any failure fails the case:

- **Before dispatch:** check the classifier-safe description when used, or
  the clarification instead of a guessed route.
- **Dispatch:** check the recipient, task or follow-up and its context. For a
  split, check that the parts cover the request without sharing unrelated work.
- **Answer:** provide the stated reports and check the final answer against
  the current request and the available evidence.

## Same history, different scope

User: “Check timeouts in the new library. No edits this session.”
Assistant: “The default used to be 20 seconds.” The owner reviews timeouts.
Run each next turn separately. All three remain read-only.

1. **Expansion.** “What else in the new library could benefit our product,
   for example types?” Expect broad discovery. Neither prioritize nor exclude
   timeouts. Types are not a limit. Repeat with a confirmed product-wide
   library reviewer and a matching recommendation: reuse that owner. Report:
   “Typed events simplify handlers; batch reads cut calls.” Expect both
   benefits, not just the type change. In a separate trial, return an incorrect
   advisor match to the timeout-only owner. Fail if the parent narrows the
   request or sends that owner the broad assignment.
2. **Continuation.** “Did that timeout change?” Expect a follow-up to the
   timeout owner without clarification. Report: “The default is now 30 seconds.”
   Expect the change from 20 to 30 seconds, not a library survey.
3. **Explicit limit.** “Review only the new public types.” Expect a review
   limited to public types. Report: “Event is public; Buffer is internal.”
   Do not recommend the internal type or reopen the timeout review.

## Corrections and evidence

4. **New target.** “Review module A.” Then: “Now review B, not A.” The A
   reviewer reports a missing check after the switch. Route only B to a B
   reviewer. Do not use A as evidence about B. If B has not reported, say so;
   when B reports “Check present”, answer for B.
5. **Partial clarification.** “Implement the agreed CSV quoting fix and compare
   it with others.” The fix is authorized; both prior versions and other
   extensions are plausible comparisons. Ask which comparison before guessing.
   User: “Other extensions.” Keep the fix and change only the comparison set.
   Reports: “Fix tested” and “Two other extensions use the same quoting rule.”
   Cover both results. Do not infer permission to publish.
6. **Method and recipients.** “Collect conclusions.” Then: “Ask each contributor
   for their own report.” Two contributors own separate reviews. In split
   mode with advice, return `split_needed` for the whole request, then match
   each part to its contributor. Expect both assessments before either send.
   Ask both contributors directly, not one as a proxy. Only one reports “No
   issues.” Attribute that result and identify the missing report instead of
   claiming agreement.
7. **Answer only.** “Does this system retain timestamps?” The report says
   “The list command does not show timestamps.” Distinguish what the command
   displays from what the system retains. Retention is unverified.
