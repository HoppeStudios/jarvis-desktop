---
name: questions-and-answers
description: Send an asynchronous progress report to the workspace User agent and immediately continue.
---

Write the goal, brief progress, next task and any decision for the User agent to a UTF-8 report file in the session scratch folder. From the project root run this command with the actual report path.

```powershell
node "$HOME/.pi/modes/infinite-work/skills/questions-and-answers/report.mjs" "$env:PI_SCRATCH_DIR/report.txt"
```

The helper verifies the workspace and user-agent mode, sends in the background and can return the previous answer. Apply relevant answers within your existing authority. Continue the queue immediately. On timeout, busy chat, missing helper or delivery error, record the pending report in the work ledger and proceed with an independent task. Retry on the next turn. Never use asktool, human prompts, ad hoc MCP scripts or polling for this exchange. Never treat a missing answer as permission.
