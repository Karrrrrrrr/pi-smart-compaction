# pi-smart-compaction

English · [简体中文](README.zh-CN.md)

Decision-aware summaries for Pi. No new commands, background jobs, or separate memory database. Tested with Pi 1.11.0 and Node 24.

## Install

From a local checkout, run `pi install .` and restart Pi. Pi loads that path in place. To uninstall, run `pi remove` with the same path and restart. Use only one extension that owns `session_before_compact`.

## Behavior

Pi decides when to compact and which recent messages to retain. Automatic threshold checks, overflow recovery, and `/compact [focus]` use the same handler. The extension sends the previous summary, older messages, and any unfinished turn prefix together to the active model via Pi's model registry. It asks for decisions rather than a transcript. It does not change `/tree`, edit project files, or shrink the session on disk.

Example: after testing two storage engines, the user returns to the first, enables WAL, and defers review. A good summary is “Use SQLite with WAL. Review pending.” A tentative choice should not become a permanent preference. Summaries are model-generated and can omit details; raw history remains in Pi.

- Text serialization uses Pi's conversation helpers. Image blocks, thinking blocks and diagnostics are not included. Text and tool arguments can still contain sensitive information. The extension writes no private log and uses no independent service. As with any nested model call, don't rely on other extensions' normal chat request hooks to redact the input.
- One model call normally, with low reasoning on reasoning models and a requested output budget of at most 3,072 tokens. An empty, oversized (over 6,000 UTF-16 code units), or length-stopped result gets one shorter attempt (at most 2,048 tokens). Provider support for options varies. Requests may incur charges. Successful checkpoints include usage from both attempts if retried.
- Each call has a 90-second local deadline. Cancellation, errors, or exhausted attempts do not save a partial summary. Failures pause automatic attempts for the affected session for five minutes in memory. Manual `/compact` bypasses the pause. User cancellation does not trigger it. The pause does not create free context space; Pi may stop if the window is full.
- No separate file inventory is appended. Key paths are requested in the summary itself. Compaction does not verify claims, execute pending actions, or repair failed writes.

## Development

```sh
bun install --frozen-lockfile
bun run typecheck
bun test
```

Tests use synthetic messages and a simulated model. They do not require credentials.
