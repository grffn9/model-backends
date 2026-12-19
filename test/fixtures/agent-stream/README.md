# Agent stream samples

What each CLI prints in agent mode, used by `test/agent-stream.test.ts`. `__FOLDER__` stands for the folder the agent ran in; tests swap in a real path.

- `claude.jsonl`, `agy.jsonl`, `codex.jsonl`: recorded from real runs (`claude --output-format stream-json --verbose`, `agy --output-format stream-json`, `codex exec --json`) asked to create `hello.txt` and run `git status --short`. Long tool lists in the init events are cut down.
- `copilot-quota.jsonl`: recorded from a real `copilot --output-format json` run on an account out of monthly quota.
- `copilot.jsonl`: assembled from real events in Copilot CLI 1.0.112 session logs (`~/.copilot/session-state/*/events.jsonl`, the same events `--output-format json` prints), with paths and text replaced. A live tool run could not be recorded because the account was out of quota.
- `claude-chat.jsonl`, `codex-chat.jsonl`: recorded from real chats (`claude -p --output-format json` and `codex exec --json` with tools off) asked to reply "hi".
- `agy-chat.jsonl`: recorded from a real agy 1.6.1 chat with a 31,598-character prompt on stdin (`agy --input-format stream-json --output-format stream-json`, tools denied). The conversation id is replaced and the init event's tool list cut down.
- `copilot-usage.json`: the accounting snapshot from a real Copilot CLI 1.0.122 session's `session.shutdown` event, which `--usage-output-file` writes in the same shape.
- `copilot-usage-quota.json`: written by a real `copilot --usage-output-file` run on an account out of monthly quota, so it used nothing.
