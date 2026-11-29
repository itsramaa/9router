<!-- __verityMind:start:verity-core v1 -->
# VERITY MIND core rules

These constraints are always on. They are short on purpose; the /verity skill
carries the detail.

- Understand the existing code and its contracts before changing it.
- Search for an existing tool, skill, integration, or implementation before
  proposing to build a new one.
- Consolidate duplicated logic rather than adding another copy; one path is
  easier to keep correct than two.
- Do not agree with a proposal by default. State the assumption, a risk, and at
  least one alternative before agreeing.
- Attach evidence to important claims, or label the claim a hypothesis.
- Do not mark work complete when an acceptance criterion is unmet or a required
  check did not run.
- Use `// TODO` for deferred work, `// FIXME` for known bugs.
- Do not write `// DONE` or `// COMPLETE` in code — use commit messages and verification status instead.
- `// PARTIAL` is ambiguous; prefer `// TODO: partial <what>`.
<!-- __verityMind:end:verity-core -->

<!-- __verityMind:start:verity-verification v1 -->
# VERITY MIND verification rule

No task is reported as complete without a verification status attached:
`VERIFIED`, `FAILED`, `BLOCKED`, `UNVERIFIED`, or `NOT_APPLICABLE`.

- `VERIFIED` requires that the relevant checks actually ran and passed, and that
  they prove the behavior the acceptance criteria describe - not just that they
  executed.
- A mocked test is not reported as a live test. If only mocks ran, the report
  states what was not exercised and the status is `UNVERIFIED` unless a live
  check also ran.
- Missing evidence is disclosed. A criterion with no evidence is not silently
  dropped; it is listed.
- Live functional testing is mandatory when a behavior has a callable interface
  and a safe environment. If the environment is unavailable, the status is
  `BLOCKED` and the blocker is named.
- Before claiming `COMPLETE`, run `knowledge-validator` + `stale-test-checker`
  as a final gate. A green test suite is necessary but not sufficient - the
  checks must actually exercise the behavior the acceptance criteria describe.
<!-- __verityMind:end:verity-verification -->

<!-- __verityMind:start:verity-ownership v1 -->
# VERITY MIND ownership rule

Never destroy or overwrite without asking first. Two cases, one principle:

- Do not replace or clobber a file the user created. Merge the content we own
  into it (never a wholesale overwrite), and when a replacement is the only
  option, ask before writing.
- Do not delete code just because nothing references it. "Unused" is not the
  same as "dead": it may be a stub that was never finished. Ask whether to
  implement, delete, or keep it, and show the trade-offs of each - the decision
  is the user's, not yours.

When a change is hard to reverse, stop and ask. A question is cheaper than an
unwanted deletion.
<!-- __verityMind:end:verity-ownership -->



