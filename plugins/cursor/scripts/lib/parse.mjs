// Stream-json parser for cursor-agent output.
// Tolerates schema drift: returns the event object verbatim (passthrough).
//
// cursor-agent reports each tool call as a pair of top-level events:
//
//   {"type":"tool_call","subtype":"started","call_id":"…",
//    "tool_call":{"editToolCall":{"args":{"path":"…"}}}}
//   {"type":"tool_call","subtype":"completed","call_id":"…",
//    "tool_call":{"editToolCall":{"args":{…},"result":{"success":{…}}}}}
//
// The key under `tool_call` names the tool (`readToolCall`, `shellToolCall`,
// `mcpToolCall`, …). Anthropic-style `{type:'tool_use', name, input}` blocks,
// which older builds and other back ends emit, are still recognised wherever
// they sit in the tree.

/**
 * @typedef {Object<string, unknown>} CursorEvent
 */

/**
 * Parse a single NDJSON line into an event object. Returns null for blank
 * or malformed lines so callers can still preserve them in the raw log.
 *
 * @param {string} line
 * @returns {CursorEvent|null}
 */
export function parseLine(line) {
  const trimmed = line.trim();
  if (trimmed.length === 0) return null;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (parsed == null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  return parsed;
}

const CHAT_ID_KEYS = ['chat_id', 'chatId', 'session_id', 'sessionId'];

function dig(obj, keys) {
  if (obj == null || typeof obj !== 'object') return undefined;
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'string' && v.length > 0) return v;
  }
  for (const v of Object.values(obj)) {
    const found = dig(v, keys);
    if (found) return found;
  }
  return undefined;
}

/**
 * @param {CursorEvent[]} events
 * @returns {string|undefined}
 */
export function extractChatId(events) {
  for (const ev of events) {
    const id = dig(ev, CHAT_ID_KEYS);
    if (id) return id;
  }
  return undefined;
}

const WRITE_TOOL_HINTS = [
  'write',
  'edit',
  'delete',
  'str_replace',
  'create_file',
  'patch',
  'apply_patch',
  'file_write',
];

function looksLikeFileWrite(name) {
  if (typeof name !== 'string') return false;
  const lower = name.toLowerCase();
  return WRITE_TOOL_HINTS.some((h) => lower.includes(h));
}

/**
 * @typedef {Object} ToolCallInfo
 * @property {string} name      `edit`, `shell`, `mcp_<server>_<tool>`, …
 * @property {unknown} input    The tool's own arguments.
 * @property {string=} callId
 * @property {'started'|'completed'|undefined} phase
 * @property {boolean|undefined} ok   Set on `completed`: did the call succeed?
 */

/**
 * Decode one cursor-agent `tool_call` event. Returns null for anything else.
 *
 * @param {unknown} ev
 * @returns {ToolCallInfo|null}
 */
export function toolCallInfo(ev) {
  if (ev == null || typeof ev !== 'object' || Array.isArray(ev)) return null;
  const obj = /** @type {Record<string, unknown>} */ (ev);
  if (obj.type !== 'tool_call') return null;
  const wrapper = obj.tool_call;
  if (wrapper == null || typeof wrapper !== 'object' || Array.isArray(wrapper)) return null;
  const kind = Object.keys(wrapper)[0];
  if (!kind) return null;
  const body = /** @type {Record<string, unknown>} */ (wrapper)[kind];
  const inner = body != null && typeof body === 'object' ? body : {};
  const args = /** @type {Record<string, unknown>} */ (inner).args;
  const result = /** @type {Record<string, unknown>} */ (inner).result;
  let name = kind.replace(/ToolCall$/, '');
  let input = args;
  if (kind === 'mcpToolCall' && args != null && typeof args === 'object') {
    const mcp = /** @type {Record<string, unknown>} */ (args);
    const server = typeof mcp.providerIdentifier === 'string' ? mcp.providerIdentifier : '';
    const tool =
      (typeof mcp.toolName === 'string' && mcp.toolName) ||
      (typeof mcp.name === 'string' && mcp.name) ||
      'tool';
    name = server ? `mcp_${server}_${tool}` : `mcp_${tool}`;
    input = mcp.args;
  }
  const phase = obj.subtype === 'started' || obj.subtype === 'completed' ? obj.subtype : undefined;
  // `result` is keyed by outcome: `success`, or `error` / `failure` /
  // `fileNotFound` / …. An unrecognised key leaves the outcome unknown.
  let ok;
  if (result != null && typeof result === 'object') {
    if ('success' in result) ok = true;
    else if (Object.keys(result).some((k) => /error|fail|notfound|reject|denied|abort/i.test(k)))
      ok = false;
  }
  return {
    name,
    input,
    ...(typeof obj.call_id === 'string' ? { callId: obj.call_id } : {}),
    phase,
    ok,
  };
}

function pickString(obj, keys) {
  if (obj == null || typeof obj !== 'object') return undefined;
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'string' && v.length > 0) return v;
  }
  return undefined;
}

/**
 * Extract human-readable text from a value that may be a plain string, an
 * Anthropic-style `content[]` array of `{type:'text', text}` blocks, or an
 * object carrying either under common keys. Returns undefined when empty.
 *
 * @param {unknown} value
 * @returns {string|undefined}
 */
export function pickText(value) {
  if (typeof value === 'string') return value.length > 0 ? value : undefined;
  if (Array.isArray(value)) {
    const parts = [];
    for (const item of value) {
      if (typeof item === 'string') parts.push(item);
      else if (
        item != null &&
        typeof item === 'object' &&
        (item.type === 'text' || item.type === undefined) &&
        typeof item.text === 'string'
      ) {
        parts.push(item.text);
      }
    }
    const joined = parts.join('');
    return joined.length > 0 ? joined : undefined;
  }
  if (value != null && typeof value === 'object') {
    for (const k of ['result', 'text', 'content', 'message']) {
      const t = pickText(value[k]);
      if (t) return t;
    }
  }
  return undefined;
}

/**
 * Yield every tool call in the tree, once per call: a cursor-agent
 * `tool_call` event when it starts (its `completed` twin is skipped, and its
 * arguments and result are never searched — a file the agent read may itself
 * hold event-shaped JSON), and any `{type: 'tool_use', name: …}` block.
 *
 * @param {unknown} node
 * @returns {Iterable<{name: string, input: unknown}>}
 */
export function* walkToolUses(node) {
  if (node == null || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) yield* walkToolUses(item);
    return;
  }
  const info = toolCallInfo(node);
  if (info) {
    if (info.phase !== 'completed') yield { name: info.name, input: info.input };
    return;
  }
  const obj = /** @type {Record<string, unknown>} */ (node);
  const type = obj.type;
  const name = typeof obj.name === 'string' ? obj.name : undefined;
  if ((type === 'tool_use' || type === 'tool_call') && name) {
    yield {
      name,
      input: obj.input ?? obj.arguments ?? obj.params ?? obj.tool_input,
    };
  }
  for (const v of Object.values(obj)) yield* walkToolUses(v);
}

const PATH_KEYS = ['path', 'file_path', 'filename', 'file', 'target', 'target_file'];

function relativeTo(cwd, path) {
  if (!cwd) return path;
  const prefix = cwd.endsWith('/') || cwd.endsWith('\\') ? cwd : `${cwd}/`;
  if (path.startsWith(prefix)) return path.slice(prefix.length);
  const winPrefix = `${cwd}\\`;
  return path.startsWith(winPrefix) ? path.slice(winPrefix.length) : path;
}

/**
 * @typedef {Object} Summary
 * @property {string} summary
 * @property {string[]} filesTouched
 * @property {string} exitReason
 * @property {boolean} success
 */

/**
 * @param {CursorEvent[]} events
 * @returns {Summary}
 */
export function summariseEvents(events) {
  const files = new Set();
  let finalText;
  let success = true;
  let exitReason = 'completed';

  // Session cwd from the `system/init` event — paths are reported absolute.
  let cwd;
  // Writes keyed by call id, so a `completed` event can retract a failed one.
  /** @type {Map<string, string>} */
  const pending = new Map();

  for (const ev of events) {
    if (ev.type === 'system' && typeof ev.cwd === 'string' && ev.cwd) cwd = ev.cwd;
    const call = toolCallInfo(ev);
    if (call) {
      if (looksLikeFileWrite(call.name)) {
        const path = pickString(call.input, PATH_KEYS);
        const key = call.callId ?? `${call.name}:${path ?? ''}`;
        if (call.phase === 'completed' && call.ok === false) pending.delete(key);
        else if (path) pending.set(key, path);
      }
    } else {
      for (const tu of walkToolUses(ev)) {
        if (!looksLikeFileWrite(tu.name)) continue;
        const path = pickString(tu.input, PATH_KEYS);
        if (path) files.add(path);
      }
    }
    const type = ev.type;
    if (type === 'result') {
      const text = pickText(ev) ?? pickText(ev.message);
      if (text) finalText = text;
      const subtype = typeof ev.subtype === 'string' ? ev.subtype : undefined;
      const isError = ev.is_error === true || ev.error != null;
      if (subtype && subtype !== 'success') {
        exitReason = subtype;
        if (subtype.includes('error') || subtype.includes('fail')) success = false;
      }
      if (isError) {
        success = false;
        exitReason = 'error';
      }
    }
  }

  if (!finalText) {
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const ev = events[i];
      if (!ev) continue;
      const type = ev.type;
      if (type === 'assistant' || type === 'message') {
        const text = pickText(ev) ?? pickText(ev.message);
        if (text) {
          finalText = text;
          break;
        }
      }
    }
  }

  for (const path of pending.values()) files.add(path);

  const summary = finalText ?? '(no final message captured)';
  return {
    summary: summary.slice(0, 4000),
    filesTouched: [...new Set([...files].map((f) => relativeTo(cwd, f)))],
    exitReason,
    success,
  };
}
