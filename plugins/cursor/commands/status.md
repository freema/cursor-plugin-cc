---
description: Show active and recent Cursor jobs for this repository.
argument-hint: '[job-id] [--all] [--json]'
disable-model-invocation: true
allowed-tools: Bash(node:*)
---

```!
node "${CLAUDE_PLUGIN_ROOT}/scripts/status.mjs" --args-stdin <<'CURSOR_PLUGIN_CC_ARGS_EOF'
$ARGUMENTS
CURSOR_PLUGIN_CC_ARGS_EOF
```

If no id was passed, render the output as a single compact Markdown table. If a specific id was passed, present the full detail block verbatim without summarisation.
