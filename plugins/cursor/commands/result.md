---
description: Print the final output of a finished Cursor job (most recent by default).
argument-hint: '[job-id] [--json]'
allowed-tools: Bash(node:*)
---

```!
node "${CLAUDE_PLUGIN_ROOT}/scripts/result.mjs" --args-stdin <<'CURSOR_PLUGIN_CC_ARGS_EOF'
$ARGUMENTS
CURSOR_PLUGIN_CC_ARGS_EOF
```

Show the result block to the user as-is. Do not truncate or summarise — the user invoked this command specifically to see the full summary. End by noting the `cursor-agent --resume=…` line if present.
