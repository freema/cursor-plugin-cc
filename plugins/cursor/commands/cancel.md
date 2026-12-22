---
description: Cancel an active Cursor job (SIGTERM, then SIGKILL after 5 s).
argument-hint: '[job-id]'
allowed-tools: Bash(node:*)
---

```!
node "${CLAUDE_PLUGIN_ROOT}/scripts/cancel.mjs" --args-stdin <<'CURSOR_PLUGIN_CC_ARGS_EOF'
$ARGUMENTS
CURSOR_PLUGIN_CC_ARGS_EOF
```

Surface the cancellation result to the user. If multiple running jobs exist, forward the error and ask which id to cancel.
