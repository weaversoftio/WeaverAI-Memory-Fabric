# Switch tasks and resume work

These commands run in authenticated Memory Fabric proxy sessions with session initialization enabled. The developer stays with the selected team and agent.

## Daily workflow

1. Run `mem:status` to check the current binding and `mem:tasks` to list running tasks.
2. Run `mem:switch-task 2` within five minutes on the same proxy, or use `mem:switch-task id:TASK_ID`. If the number expires, list tasks again.
3. Run `mem:handoff` to save reported progress. For a precise next step, use `mem:handoff {"next":"Run parser tests","blockers":"Waiting for fixture"}`. A plain text note also works. Each explicit note replaces the previous explicit note. Keep credentials out of notes.
4. In a fresh session choose the same team, then run `mem:resume id:TASK_ID`. A different authorized agent can resume for the same user. The current task can also be refreshed with `mem:resume`.
5. Run `mem:context` after an ordinary request. The latest local sample shows hook times, content sizes and available resource IDs. Token estimates assume four UTF-16 units per token. They exclude client history and protocol overhead. No token limit is enforced.
6. Only the creator can run `mem:complete-task TASK_ID`. Completion leaves the task selected. Choose another running task before continuing.

Switching checkpoints the outgoing task before rebinding. It leaves the existing client transcript intact. For unrelated or sensitive work, use a fresh conversation. A resume restores working notes, not the model's internal state, files, Git checkout or permissions. Verify test and Git claims independently. Approval notes never authorize actions.

## Evidence and privacy

Automatic extraction reads up to 30 recent L0 records for the current team, user, agent, task and session. It selects assistant excerpts and keeps source IDs. Configured inference can select matching lines. Local matching works when inference is unavailable. It can miss evidence, especially outside English. No match preserves existing progress or saves metadata alone. Disabled capture, delayed writes and missing task IDs can limit coverage. A failed checkpoint request prevents the switch. Check `mem:status` before retrying.

Core stores the latest automatic checkpoint and explicit handoff separately per instance, team, user and task. Private data stays until overwritten or the corresponding task, user or team is deleted. There is no automatic checkpoint expiry. Database backups follow operator policy. Earlier experimental proxy-local files are not imported.

## Operator rollout

1. Upgrade Core first. Startup creates the SQLite table or MongoDB collection and unique index for `meta_checkpoints`. Verify that all Core replicas use the same durable backend. Independent local SQLite files do not provide shared storage.
2. Upgrade Panel before enabling task-scoped MCP writes. Upgrade Proxy with task context injection enabled. In multi-proxy deployments configure shared Redis sessions and `WAMF_REQUIRE_SHARED_SESSIONS=true`. Keep a single CLI session on the same proxy where possible. Numbered choices, diagnostics and command locks are process-local.
3. For session-aware MCP, configure `MEMORY_SESSION_PROXY_URL` with the trusted internal proxy origin. Forward the same user key, service ID and current `X-Memory-Session-Id` or `X-Claude-Code-Session-Id` on each tool request. Use protected transport. Never reuse a fixed session ID across developers. Dedicated proxy capture installations can set `MEMORY_CLAUDE_CAPTURE_OWNER=proxy` to prevent duplicate Claude hook capture.
4. Confirm a mismatched session is rejected. Without a session header, standalone tools retain agent-wide behavior unless explicit task filters are supplied. Tool discovery can run before a task is selected. Bound clients support L0/L1 reads and L1 saves. Agent-wide edits and deletes are blocked in bound mode.
5. Before rollback disable session-bound MCP traffic and roll back clients before Core. Preserve the additive checkpoint storage for recovery.

## Release validation

Use two tasks with distinct synthetic markers. Check A → B → A, then a new session, a second authorized agent and an unrelated user. Check MCP search and save after each switch. Repeat after replacing a proxy pod. Verify restored context and retrieval IDs separately from previous client history. Compare prompt tokens, hook time and first-token latency using the same model and cache conditions. Do not infer improved generation speed from smaller prompts.
