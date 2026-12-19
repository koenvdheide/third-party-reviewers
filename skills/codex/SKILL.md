---
name: codex
description: >-
  Use when the user asks for an independent Codex (OpenAI) perspective on a
  concrete question or artifact: brainstorming, breakage review, red-teaming, simplification,
  churn and strategic design reviews, debugging, reviewing
  plans, diffs, prose or UI text, extracting requirements, rollout, test gaps, explanation,
  incident analysis or security hypotheses. Requests naming Codex or an
  OpenAI model for that work select this skill. Exclude questions about the
  provider's API, SDK, pricing or model capabilities.
---

# Codex as a thinking partner

Before selecting a mode, starting a review or handling results, read the [shared review guide](../review-guide.md), resolving the path from this skill's directory. If it cannot be read, report the missing guide before running a review.

## Starting a review

Use `review_start` with `reviewer: "codex"`, following the shared guide.

The tool runs the Codex CLI in a read-only sandbox from the current session directory, with live web search and an ephemeral session. Codex reads `artifact.files` from disk; prefer files when surrounding code matters.

## Model and effort

For a meaningfully complex task (red-teaming a spec or plan, a multi-file diff or design, debugging, an incident or security analysis), pass `model` set to the most capable model in the catalog `codex debug models` prints (the entry whose description says so), whatever Codex is configured to use. For anything else, omit `model` for the model Codex is configured to use; the run then records `model` as null, so name it as Codex's configured default. Omit `effort` for the mode-specific defaults. Override when explicitly requested or justified by the material; the tool's `effort` parameter lists the accepted values.

## Permissions, failures and recovery

An `artifact.files` path does not prove access. Codex does not populate `deniedSteps`, so an empty list cannot establish that every read or search succeeded. Check the returned response for missing evidence.

For an inaccessible target, verify the path and local readability. If a sanitized excerpt supplies the missing evidence, use `artifact.text` and state the narrower scope. Report any necessary repository context that stays inaccessible. Do not bypass the read-only sandbox.
