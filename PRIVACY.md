# Privacy policy

This policy covers the third-party-reviewers plugin for Claude Code. The plugin runs reviews of your work through the Codex or Antigravity CLI and keeps track of what happens to their findings.

## What goes over the network

Every review sends data over the network, through the reviewer CLI you have configured:

- Codex (`codex`) sends the review to OpenAI, or to whichever provider your Codex configuration names. It runs with live web search turned on, so it may also search the web.
- Antigravity (`agy`) sends the review to Google, or to whichever endpoint your Antigravity configuration names.

The review prompt holds what Claude puts in it: the question, instructions, any inline text, and the paths of the files to review. For Antigravity it also holds the full contents of those files. While it works, the reviewer can read any file its own permission settings allow, which may include files outside the project, and what it reads goes to its provider as well.

How a provider handles this data depends on your account with it and the terms that apply to that account. Their general privacy policies are a starting point: [OpenAI](https://openai.com/policies/privacy-policy/), [Google](https://policies.google.com/privacy). Each CLI may also send its own telemetry, depending on its settings.

Review results and your overrules go into your Claude conversation, so they reach Claude's model provider with the rest of the conversation and are kept with it under your Claude Code settings.

The plugin itself has no server, makes no other network requests and adds no telemetry. The author receives no data from it.

## What stays on your machine

- Each review's details, response and findings, and what was decided about them, are kept per conversation in the plugin's store file, under `plugins/store/` in your Claude Code configuration directory, so a resumed conversation has them again. When a session starts, the plugin deletes the least recently saved conversations beyond the first 2 MiB, always keeping the current one. A running review's details are kept in its temporary directory instead (below).
- To check the reviewer's citations, the plugin reads the cited files locally. It keeps only the result of the check.
- Each review has a temporary directory, under `third-party-reviewers/` in your system temp folder, or `third-party-reviewers-<user>/` under `/tmp` without one. It holds the review prompt (for Antigravity, with the contents of the files under review), everything the reviewer printed, and the review's details and targets with the conversation's id, so that the review survives Claude Code exiting. A failed launch deletes it at once. Otherwise, when a later session starts, the plugin deletes it once the review's result is saved and the conversation has it or the review was stopped, or once neither the directory nor the files directly in it have changed for a week. A deletion that fails shows you the path; a directory the plugin cannot list or read is left for the next session start.
- Codex runs with `--ephemeral`, so it doesn't save the session transcript. Both CLIs keep their own history, logs or cache according to their own settings, and the plugin doesn't delete those.

## Contact

Questions about this policy go to the [issue tracker](https://github.com/koenvdheide/third-party-reviewers/issues).
