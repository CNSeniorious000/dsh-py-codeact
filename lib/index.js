/**
 * `dsh-py-codeact` — a CodeAct agent loop over a PERSISTENT Python REPL.
 *
 * This ordinary tool plugin owns an IPython kernel with globals surviving between calls. DSH's PTC seam also supports persistent execution; this plugin retains IPython's magics, history and introspection as its action space.
 *
 * It emits native PTC dispatch events; the browser client retains their parent tree even when streaming execution precedes the final tool call.
 *
 * @module dsh-py-codeact
 */

import { contentHasImage, createUserMessage } from '@deepseek-ai/dsh-llm'
import * as tools from '@deepseek-ai/dsh-tools'
import { scopeTarget } from '@deepseek-ai/dsh-scope'
import { randomUUID } from 'node:crypto'
import xidStart from '@unicode/unicode-15.0.0/Binary_Property/XID_Start/regex.mjs'
import xidContinue from '@unicode/unicode-15.0.0/Binary_Property/XID_Continue/regex.mjs'
import { KERNEL_PY, PythonKernel } from './kernel.js'
import { readStreaming, readToolConcurrency } from './settings.js'
import { SubcallScheduler } from './subcall-scheduler.js'

// Newer hosts moved Python SDK rendering out of the tool registry; retain the old exports for supported legacy hosts.
// 0.2.3-alpha.2 then dropped the Python flavor from the released executor, so a host without a renderer uses the vendored copy.
const legacyHost = Boolean(tools.renderToolsSdkPy)
const { defineTool } = tools
const { jsonSchemaToPy, renderToolsSdkPy } = legacyHost ? tools : await import('./py-types.js')
const pipelineApi = legacyHost ? undefined : await import('@deepseek-ai/dsh-tools/pipeline')

// 0.2.3 moved the brander off the `./brand` subpath; hosts before 0.1.2-alpha.2 named it `CallId`.
const llmBrand = await import('@deepseek-ai/dsh-llm/brand').catch(() => undefined)
const CallId = (await import('@deepseek-ai/dsh-llm')).ToolCallId ?? llmBrand?.ToolCallId ?? llmBrand?.CallId ?? ((id) => id)

/** Same prompt band as Code Mode's `tools:sdk`: tool guidance is 100–199. */
const TOOLS_MODULE = '__dsh__.tools'

const SDK_SECTION_ORDER = 150

/** Behind the tool listing, because the listing is what says whether a delegation tool is even there to orchestrate. */
const ORCHESTRATION_SECTION_ORDER = 160

/**
 * Ahead of the tool-guidance band, for the reason Code Mode orders its own code-only rule there: the model should read WHICH tools it may call before it reads what each one is for. Behind it sit thousands of characters of per-tool guidance ("use the read tool, not cat") that still apply — but by a different route than the one they imply.
 */
const RULE_SECTION_ORDER = 99

const PLUGIN_NAME = 'dsh-py-codeact'

/**
 * This plugin's `MessageSource`, spelled for the host's session format generation.
 *
 * Session format v4 (0.1.7+) refuses the released plugin wrapper on the WRITE path — the published
 * catalog's `encodeCurrentEvent` throws `format v4 message requires a producer-owned source kind`
 * and the injected message never persists — while a v2→v3 migration admits only its closed
 * `SOURCE_KINDS` set, where `plugin` is the one plugin literal. So the literal follows the format
 * generation, exactly like the dispatch tag below. Probed against the published
 * `@deepseek-ai/dsh-session-format-catalog` (encodeCurrentEvent, one user/message per literal):
 *
 *   0.1.5-rc.1 / 0.1.6-alpha.2 (v3 writer)   wrapper OK    `plugin:<name>` OK
 *   0.1.7-rc.2 / 0.2.0-rc.1   (v4 writer)   wrapper THROW `plugin:<name>` OK
 *
 * `plugin:<name>` is also what the v3→v4 migration rewrites a wrapper into for an unlisted
 * producer (`producerKind()` in session-format-v3-to-v4), so both spellings converge on one kind
 * across released history and neither form loses attribution.
 */
const pluginSource = (session, extra) => (session?.header?.version >= 4
  ? { kind: `plugin:${PLUGIN_NAME}`, ...extra }
  : { kind: 'plugin', plugin: PLUGIN_NAME, ...extra })

/** The notice source for one session: our identity plus the `notice` form and its summary. */
const noticeSource = (session, summary) => pluginSource(session, { form: 'notice', summary })

const EXCLUSIVE_RULE = `## Tool access

\`python\` is the ONLY tool you may call directly. Every other capability is a function inside this interpreter, imported from \`__dsh__.tools\` — that virtual module is the seam between your Python session and the harness. Reach for a capability by writing code that calls it, not by emitting a tool call.
`

/**
 * Shown for the rest of the conversation once this agent's interpreter has been replaced — not just in the observation of the cell that noticed.
 *
 * A one-shot prefix is the wrong shape for this fact. Several turns later the transcript still shows the cells that bound those names, and nothing on screen says they are dead; the model reads a `NameError` on a name it can see above as its own mistake and retries. A section is re-read every turn, which is what a standing fact needs.
 */
const RESTART_NOTICE = `## Python session lost

The dsh process restarted, so the interpreter went with it: every variable, import, open handle and background task from the cells above is gone. Their code is still in the transcript; nothing it bound is live.

A \`NameError\` on a name you can see bound above is that, not your mistake. Rebuild what you need.
`

const INSTRUCTIONS = `## Writing code for the \`python\` tool

Your action space is Python. Each call runs one cell in a **persistent IPython session**: names you bind stay bound for the rest of the session, so build state up across calls instead of re-deriving it. Imports, dataframes, open handles, connections all survive — and so does execution history (\`_\`, \`__\`, \`Out[n]\`).

- Top-level \`await\` works. So do IPython magics: \`%whos\` to see what you have bound, \`%timeit\`, \`%run script.py\`, \`%%writefile\`, \`obj?\` / \`obj??\`, \`%cd\`.
- The cell's LAST expression is echoed back to you, like a REPL prompt — that is the return channel, and reaching for it first keeps cells short. Use \`print(...)\` when you want to RESHAPE what comes back — label several values, format a table, show a slice of something large — not to hand over a value the last line would have echoed anyway.
- Mind what the last line evaluates TO. Ending on \`Path(p).write_text(text)\` echoes the byte count; ending on \`d[k] = v\` echoes nothing. Put the thing worth seeing last, or end with an explicit \`None\` when the cell has nothing to report.
- Tools are awaitable functions: \`from __dsh__.tools import read\`, then \`await read(file_path=...)\`. Keyword arguments only. Each returns that tool's canonical JSON value. The import survives, so import once and reuse.
- Compose them with ordinary Python — that is the whole point of this loop. Discover targets in code and feed them straight in rather than naming each one literally: \`for p in Path('src').rglob('*.py'): await read(file_path=p)\`, or \`await asyncio.gather(*(read(file_path=p) for p in paths))\`. Arguments are serialized for you, so \`Path\`, \`datetime\` and friends can be passed as they are.
- You also have DIRECT filesystem access, and for bulk work it is the better tool: \`Path(p).read_text()\` is one syscall, while \`read\` is a full round-trip through the harness plus a row in the trajectory. Walking a tree, counting matches, reading fifty files to keep three — do it with \`pathlib\`/\`re\` and surface only the conclusion. Reach for the bridged \`read\` when you want what it adds on top: \`offset\`/\`limit\` windowing and its truncation budget for a file too big to hold, or \`read_image\`. An image cannot come back through the cell — a tool result carrying one is attached to the conversation AFTER the run, so call it, end the cell, and look at the image on your next step. What the cell itself receives is only the metadata (path, dimensions), which is not something you can read.
- \`!uv pip install <pkg>\` installs into this interpreter's environment and the package imports in the SAME CELL — no restart, no second cell to pick it up. Shell escapes (\`!cmd\`) do not fail the cell on a non-zero exit — check the output, or use \`subprocess.run(..., check=True)\`.
- Each session, including a delegated subagent, has its own interpreter. Pass data through tool arguments, results, or files; Python objects are not shared across sessions.
- A FAILED tool call raises \`ToolCallError\` (\`.tool_name\`, plus the message); catch it and continue.
- Independent calls may overlap with \`asyncio.gather\`. Sequence dependent work with plain \`await\`. A gather hands back every answer in FULL, so the line AFTER it decides what the batch costs: end on what you pulled out of \`res\`, never on \`res\` itself.
- ONLY the cell's output and its final expression come back to you. Tool results consumed inside the cell never enter the conversation, so filter and aggregate in code and surface just the conclusion. Don't know the shape yet? Ask for the SHAPE, not the payload — \`r.keys()\`, \`len(r["results"])\`, \`r["results"][0]\` — then extract on the next line.
- A cell that raises returns the traceback and the session keeps every prior binding — fix it in the next cell rather than starting over.
- Only \`await\` points are interruptible. Prefer async APIs over blocking ones, and avoid unbounded CPU loops: they can only be stopped by killing the interpreter, which loses all state.

The available tools:`

const STREAMING_INSTRUCTIONS = `## Writing code for the \`python\` tool

Write raw Python with top-level \`await\` in a persistent namespace. Stable statements execute once while you are generating the source. Selected block bodies, including \`if\` and \`async with\`, can run before the block closes; loops and other buffered suites wait for a complete boundary. Earlier effects survive a later error or interrupted response, so do not replay the whole call to recover.

Only the first \`python\` call in a response executes as it streams; any further call in that same response waits and runs as an ordinary cell after it. Put independent work in one cell with \`asyncio.gather\`.

Use \`print(...)\` for results and \`help(...)\` for introspection. IPython magics, shell escapes, execution history, and automatic echo of the final expression are unavailable in streaming mode.

Other tools are awaitable functions in \`__dsh__.tools\`: import them, then call with keyword arguments. Failed calls raise \`ToolCallError\`. Imports and variables survive across calls. Each session, including a delegated subagent, has its own interpreter. Only explicit output returns to the model; inspect and aggregate tool results in Python.

The available tools:`

/**
 * Orchestration is the one thing this loop can express that a tool-calling loop cannot: a fan-out whose shape is decided in code rather than by the model emitting N calls and reading N results back into its context. Worth its own section for the reason Code Mode's own guidance is separate from its tool listing — the listing says what exists, this says what to build out of it.
 *
 * Deliberately names no tool: the delegation tool's name is configurable (`dsh-tool-subagent` defaults to `subagent`) and it may not be mounted at all, so the text points at the listing above instead of asserting a binding that might not be there.
 */
const ORCHESTRATION = `## Orchestrating delegations

The delegation tool is an awaitable — Python IS the orchestration. \`asyncio.gather\` fans out, \`while\` decides how many rounds, \`if\` decides what survives.

Its result is a union keyed by \`kind\`, and by default it settles in the background and hands back an id (\`continuable: true\`). Pass \`run_in_background=False\` when this cell needs the answer; the text sits in \`"output"\`, a list of content blocks:

\`\`\`python
from __dsh__.tools import <delegation-tool> as delegate
import asyncio, json

LIMIT = asyncio.Semaphore(4)   # a dozen children racing for one upstream finish later than a few at a time

async def ask(desc, prompt, timeout=600):
    async with LIMIT:   # a gather waits out its slowest member forever, so give every child a deadline
        r = await asyncio.wait_for(delegate(description=desc, prompt=prompt, run_in_background=False), timeout)
    return "".join(b.get("text", "") for b in r["output"] if isinstance(b, dict))

def as_json(text):   # the child tends to wrap its JSON in a sentence
    return json.loads(text[text.index("{"):text.rindex("}") + 1])
\`\`\`

**Carry each item through its own chain instead of stage by stage.** Gather the chains, not the stages, so one item is being verified while another is still being found:

\`\`\`python
SCHEMA = '{"refuted": true, "reason": "why"}'   # example VALUES: a child handed {"refuted": bool} copies that literally, and the parse dies rather than the work

async def survives(claim):
    verdict = await ask("refute", f"Refute this, and default to refuted when unsure: {claim}. Reply as JSON: {SCHEMA}")
    return not as_json(verdict)["refuted"]

async def chain(dim):
    claims = as_json(await ask(f"review {dim}", PROMPTS[dim]))["findings"]
    votes = await asyncio.gather(*(survives(c) for c in claims))
    return [c for c, ok in zip(claims, votes) if ok]

rows = await asyncio.gather(*(chain(d) for d in DIMENSIONS), return_exceptions=True)
kept = [c for row in rows if not isinstance(row, BaseException) for c in row]
\`\`\`

Independent tool calls overlap by default. When the user enables tool concurrency policy, the host's declarations determine which calls can overlap. Carrying each chain forward avoids waiting for the slowest member at every stage. Reach for a barrier where the next step needs the whole previous one at once — dedup, an early exit, ranking candidates against each other.

Isolate every child's failure, the way \`return_exceptions=True\` does above: one that dies on its token limit or answers unparseably otherwise takes the whole batch with it, and the siblings that did finish are worth more than the round.

Keep each prompt to what only that child could be told — point it at a path and let it read the file, since it shares this filesystem. Pasting a file into a prompt is what walks a child into that limit.

The shape need not be settled before the first call either: keep running rounds while one still turns up something new, deduping against everything SEEN rather than against what survived — dedup against the survivors and every rejected claim comes back next round.
`

/**
 * Whether any visible tool delegates to a subagent, detected by the SHAPE of its declared output rather than by name: `toolName` is configurable (`dsh-tool-subagent` defaults to `subagent`), so a name test would miss a renamed mount, and the three-branch union below is one no other tool in a stock catalogue declares.
 *
 * The branches are a static literal in `dsh-tool-subagent` — `background` and `continuable` stay in the schema even where config cannot reach them — so this holds regardless of how that plugin is configured.
 */
function hasDelegationTool(schemas) {
  return schemas.some((schema) => {
    const branches = schema.output?.oneOf
    if (!Array.isArray(branches)) return false
    return ['foreground', 'background', 'continuable'].every((expected) => branches.some((b) => b?.properties?.kind?.const === expected))
  })
}

/**
 * The wrapper dsh's MCP client puts around every result: `{ content, structuredContent? }`, with
 * `content` the protocol's block array and `structuredContent` the server's own payload. Detected
 * by shape rather than by an `mcp__` name, because the shape IS the declared contract — the client
 * builds exactly this schema, `additionalProperties: false` and all.
 *
 * @returns the payload's schema when the server declares one, `null` when this is not an envelope,
 *   and `undefined` for an envelope carrying only text.
 */
function mcpPayloadSchema(schema) {
  if (schema?.type !== 'object' || schema.additionalProperties !== false) return null
  const keys = Object.keys(schema.properties ?? {})
  if (keys.length !== 2 || !keys.includes('content') || !keys.includes('structuredContent')) return null
  if (schema.properties.content?.type !== 'array') return null
  return Array.isArray(schema.required) && schema.required.includes('structuredContent') ? schema.properties.structuredContent : undefined
}

/** @internal exported for the suite. The same wrapper at run time. A value is only unwrapped when it carries nothing but the wrapper's own keys. */
export function mcpPayload(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const keys = Object.keys(value)
  if (!keys.includes('content') || !Array.isArray(value.content)) return undefined
  if (keys.some((k) => k !== 'content' && k !== 'structuredContent')) return undefined
  return 'structuredContent' in value ? { value: value.structuredContent } : { value: contentText(value.content) }
}

/** dsh's schema subset, from `assertSupportedJsonSchema`: eight constraint keywords plus four annotations, enforced whole-tree and all-or-nothing. */
const SCHEMA_CONSTRAINTS = new Set(['type', 'oneOf', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const'])
const SCHEMA_SUBSET = new Set([...SCHEMA_CONSTRAINTS, 'description', 'title', 'default', 'examples'])

// DSH names inline objects. Let it name Pydantic's local definitions the same way, without
// following external references or merging competing structural constraints.
function localDefinition(root, node) {
  // Pydantic v1 wraps a bare reference in allOf when a field has its own title or description.
  // Keep siblings visible to the structural guard below and leave real intersections alone.
  if (!('$ref' in node) && Array.isArray(node.allOf) && node.allOf.length === 1) {
    const { allOf: [ref], ...siblings } = node
    if (typeof ref?.$ref === 'string' && Object.keys(ref).length === 1) node = { ...siblings, $ref: ref.$ref }
  }
  if (typeof node.$ref !== 'string' || !node.$ref.startsWith('#/')) return
  if (Object.keys(node).some((key) => SCHEMA_CONSTRAINTS.has(key) || ['allOf', 'anyOf', 'not', 'if', 'then', 'else'].includes(key))) return
  const lookup = ([table, ...keys]) => {
    if (!['$defs', 'definitions'].includes(table) || !keys.length) return
    let value = root[table]
    for (const part of keys) {
      const key = part.replaceAll('~1', '/').replaceAll('~0', '~')
      if (/~(?![01])/.test(part) || !value || typeof value !== 'object' || !Object.hasOwn(value, key)) return
      value = value[key]
    }
    return value
  }
  const path = node.$ref.slice(2)
  try {
    // Prefer the JSON Pointer. Some providers encode a slash within a key as %2F instead of ~1.
    return lookup(decodeURIComponent(path).split('/')) ?? (/%2f/i.test(path) ? lookup(path.split('/').map(decodeURIComponent)) : undefined)
  } catch { return }
}

// Convert Draft 4 flags before intersecting bounds. A stricter inclusive minimum must
// not inherit a boolean flag attached to a weaker minimum in a shared definition.
function numericExclusives(node, fallback) {
  if (node.exclusiveMinimum !== true && node.exclusiveMaximum !== true) return node
  const result = { ...node }
  if (node.exclusiveMinimum === true) result.exclusiveMinimum = node.minimum ?? fallback.minimum ?? true
  if (node.exclusiveMaximum === true) result.exclusiveMaximum = node.maximum ?? fallback.maximum ?? true
  return result
}

// A bound beside a $ref or union further restricts its target. Never widen a shared definition.
function constrained(target, node) {
  target = numericExclusives(target ?? {}, node)
  node = numericExclusives(node, target)
  const result = { ...target }
  if (node.description !== undefined) result.description = node.description
  for (const [key, value] of Object.entries(node)) {
    if (value === true && (key === 'exclusiveMinimum' || key === 'exclusiveMaximum') && !Number.isFinite(target[key])) result[key] = true
    if (!Number.isFinite(value)) continue
    const lower = ['minimum', 'exclusiveMinimum', 'minLength', 'minItems', 'minProperties'].includes(key)
    if (!lower && !['maximum', 'exclusiveMaximum', 'maxLength', 'maxItems', 'maxProperties'].includes(key)) continue
    if (!Number.isFinite(target[key]) || (lower ? value > target[key] : value < target[key])) result[key] = value
  }
  return result
}

// Promote a branch's bounds only if the other choice is null.
function boundedValue(node) {
  const choices = node?.oneOf
  if (!Array.isArray(choices)) return node
  const other = choices.findIndex((branch) => branch?.type === 'null')
  if (choices.length === 2 && other >= 0) return constrained(choices[1 - other], node)
}

function fieldRange(name, node, depth = 0) {
  const value = boundedValue(node)
  if (!value) return
  const ranges = [bounds(name, value)]
  if (value.type === 'array' && value.items) {
    const item = depth ? `item${depth + 1}` : 'item'
    const limit = fieldRange(item, value.items, depth + 1)
    if (limit) ranges.push(`all(${limit} for ${item} in ${name})`)
  }
  const range = ranges.filter(Boolean).join(depth ? ' and ' : ', ')
  if (!range || value === node) return range
  return depth ? `${name} is None or ${range}` : `${range} if not None`
}

function bounds(name, node) {
  let min, max, openMin = false, openMax = false
  if (node.type === 'number' || node.type === 'integer') {
    min = node.minimum
    max = node.maximum
    // Draft 4 used boolean flags alongside minimum/maximum.
    openMin = node.exclusiveMinimum === true
    openMax = node.exclusiveMaximum === true
    if (Number.isFinite(node.exclusiveMinimum) && (!Number.isFinite(min) || node.exclusiveMinimum >= min)) {
      min = node.exclusiveMinimum
      openMin = true
    }
    if (Number.isFinite(node.exclusiveMaximum) && (!Number.isFinite(max) || node.exclusiveMaximum <= max)) {
      max = node.exclusiveMaximum
      openMax = true
    }
  } else {
    const unit = node.type === 'string' ? 'Length' : node.type === 'array' ? 'Items' : node.type === 'object' ? 'Properties' : null
    if (!unit) return
    name = `len(${name})`
    min = node[`min${unit}`]
    max = node[`max${unit}`]
    if (!Number.isInteger(min) || min < 0) min = undefined
    if (!Number.isInteger(max) || max < 0) max = undefined
  }
  if (!Number.isFinite(max)) return Number.isFinite(min) ? `${name} ${openMin ? '>' : '>='} ${min}` : undefined
  const upper = `${name} ${openMax ? '<' : '<='} ${max}`
  return Number.isFinite(min) ? `${min} ${openMin ? '<' : '<='} ${upper}` : upper
}

/**
 * Rewrite a raw schema into {@link SCHEMA_SUBSET}, so a keyword that carries no type information cannot cost a field the type sitting right beside it.
 *
 * The subset is validated whole-tree and rejection is total, so ONE unrecognised keyword anywhere collapses the entire annotation: `{"type": "string", "minLength": 1}` renders `Any` where `{"type": "string"}` renders `str`. Those keywords are what Pydantic and FastMCP emit for `Field(min_length=1)`, `float` and `str | None`, and `$schema` sits on the root of most generated schemas — so this is not an exotic case, it is every MCP server built on one. A required search query arriving as `query: Any` tells the model nothing while looking like it did.
 *
 * Resolve local definitions, normalize unions and move field bounds into descriptions before dropping keywords the renderer cannot take. DSH still chooses the Python types and names every class.
 */
function expanded(node, root = node, context = { active: new Set(), remaining: 64 }) {
  if (typeof node !== 'object' || node === null || Array.isArray(node)) return node
  const target = localDefinition(root, node)
  // A path guard stops cycles. The shared budget also bounds fan-out in acyclic graphs.
  if (target && typeof target === 'object' && !Array.isArray(target) && !context.active.has(target) && context.remaining > 0) {
    context.remaining--
    context.active.add(target)
    const resolved = expanded(constrained(target, node), root, context)
    context.active.delete(target)
    return resolved
  }
  const result = { ...node }
  const choices = node.oneOf ?? node.anyOf
  if (Array.isArray(choices)) result.oneOf = choices.map((branch) => expanded(branch, root, context))
  if (node.items) result.items = expanded(node.items, root, context)
  if (node.properties && typeof node.properties === 'object') {
    const payload = mcpPayloadSchema(node)
    result.properties = Object.fromEntries(Object.entries(node.properties).map(([name, child]) => {
      // A bridged payload can carry its own definitions. Fall back to the envelope's tables.
      if (child && child === payload && (child.$defs || child.definitions)) {
        const scope = { $defs: root.$defs, definitions: root.definitions, ...child }
        return [name, expanded(child, scope, context)]
      }
      return [name, expanded(child, root, context)]
    }))
  }
  return Array.isArray(node.type) && !choices ? typeUnion(result) : result
}

// DSH needs one scalar type per branch. A literal constraint can rule out a type entirely,
// e.g. type: ['string', 'null'] with const: 'red' must not acquire a None arm.
function typeUnion(node) {
  const types = [...new Set(node.type)].filter((t) => t !== 'null')
  if (node.type.includes('null')) types.push('null')
  const oneOf = []
  for (const type of types) {
    if (!['string', 'integer', 'number', 'boolean', 'array', 'object', 'null'].includes(type)) continue
    const matches = (v) => type === 'integer' ? Number.isInteger(v)
      : (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v) === type
    if ('const' in node && !matches(node.const)) continue
    const branch = { type }
    if (type === 'array' && node.items) branch.items = node.items
    if (type === 'object') {
      for (const key of ['properties', 'required', 'additionalProperties']) if (key in node) branch[key] = node[key]
    }
    if ('const' in node) branch.const = node.const
    if (Array.isArray(node.enum)) {
      branch.enum = node.enum.filter(matches)
      if (!branch.enum.length) continue
    }
    oneOf.push(branch)
  }
  return constrained(oneOf.length === 1 ? oneOf[0] : { oneOf }, node)
}

function narrowed(node, field) {
  if (typeof node !== 'object' || node === null || Array.isArray(node)) return node
  const rewrite = (key, value) => {
    if (key === 'items') return narrowed(value)
    if (key === 'oneOf' && Array.isArray(value)) return value.map((branch) => narrowed(branch))
    if (key === 'properties' && typeof value === 'object' && value !== null) {
      const fields = spellParams(Object.entries(value).map(([name, child]) => ({ name, child })))
      const overflow = overflowName(fields)
      return Object.fromEntries(fields.map((p) => [p.raw ?? p.name, narrowed(p.child, isSpelled(p) ? p.name : `${overflow}[${JSON.stringify(p.name)}]`)]))
    }
    return value
  }
  // A name in the subset is not enough: dsh takes `additionalProperties` only as a BOOLEAN, so the schema-valued form Pydantic emits for `dict[str, str]` is rejected however clean its child is — narrowing that child repairs nothing, and dropping it costs the annotation nothing dsh could have expressed.
  const keep = ([key, value]) => SCHEMA_SUBSET.has(key) && (key !== 'additionalProperties' || typeof value === 'boolean')
  const schema = Object.fromEntries(Object.entries(node).filter(keep).map(([key, value]) => [key, rewrite(key, value)]))
  // DSH accepts descriptions on both parameters and TypedDict fields, but rejects the
  // entire schema if one validation keyword reaches its renderer.
  const range = field && fieldRange(field, node)
  if (range) schema.description = typeof schema.description === 'string' && schema.description.trim() ? `${schema.description.trimEnd()} (${range})` : range
  return schema
}

/**
 * Project one tool schema onto the wire spec the kernel builds a binding from: dsh's description becomes the function's docstring, its parameters become a keyword-only signature. Both the parameter annotations and the return type come from {@link renderTypes}, which reads them out of dsh's own render, so the kernel needs no JSON-Schema mapper of its own.
 *
 * The return type comes from the tool's own `output` schema — the shape of the canonical value the call actually resolves to. It is the one annotation a model cannot recover by reading harder: a parameter it gets wrong fails loudly at the call, while an unknown return shape is only discoverable by calling once and printing the result, which is a whole extra turn per tool.
 */
function toolSpec(schema, returns, annotated) {
  const parameters = schema.parameters ?? {}
  const properties = parameters.properties ?? {}
  const required = new Set(Array.isArray(parameters.required) ? parameters.required : [])
  return {
    name: schema.name,
    doc: schema.description,
    // Absent only if the render dropped this tool, which it does not: `renderTypes` emits one
    // entry per schema, and a schema with no `output` at all comes back as `Any` from there.
    returns: returns.get(schema.name) ?? 'Any',
    params: spellParams(Object.entries(properties).map(([name, node]) => ({
      name,
      // `annotated` is dsh's own render of this parameter, read back from the block it names its classes in; `jsonSchemaToPy` is the fallback for what that render degrades — a `oneOf` at any property collapses the whole args type, and it has no name to give an object anyway.
      type: annotated.get(name) ?? jsonSchemaToPy(node),
      required: required.has(name),
      // What the parameter MEANS, which its type cannot say — `queries` is `list[str]` either way, and only the prose says 1–4 of them. Rendered beside the parameter as a comment AND carried to the kernel, so `read?` agrees with the block instead of being the poorer of the two. `undefined` drops out of `JSON.stringify`, so a parameter without one costs the wire and `specsKey` nothing.
      doc: node?.description,
    }))),
  }
}

/**
 * @internal exported for the suite, which runs the block it renders. Every visible tool's spec, plus the `TypedDict` declarations their return annotations name.
 *
 * Both consumers go through here so they cannot disagree: the prompt block declares the classes,
 * and the kernel sends the same `returns` text on to `inspect.Signature`, so `read?` shows the
 * name the block above it defines. It also keeps `toolSpec` off `.map`, where the callback's
 * second argument is the INDEX — a number, so a default parameter never fires and the accumulator
 * is silently a `0`.
 */
export function toolSpecs(schemas) {
  // Whatever the kernel refuses to bind, this side must not advertise. `build_bindings` drops every
  // `_`-leading name plus `set(vars(ToolsModule)) | set(vars(types.ModuleType)) | {"ToolCallError",
  // "mcp"}`, whose only members that do not already start with `_` are those last two — so the whole
  // reservation mirrors as the three lines below. Only `mcp` was carried across, and the block
  // happily wrote `from __dsh__.tools import ToolCallError, ToolCallError, _private, read`: an
  // `ImportError` on a name nothing binds, and a duplicate that resolves to the exception class the
  // instructions tell the model to catch, so `await ToolCallError(...)` raises an unexplainable
  // `TypeError`. Dropped here rather than at the render, which is downstream of the declarations:
  // one with an object output still had its `TypedDict` emitted, referenced by nothing.
  const sorted = [...schemas].filter((schema) => !RESERVED_NAMES.has(schema.name) && !schema.name.startsWith('_')).sort(byName)
    .map((schema) => ({ ...schema, parameters: narrowed(expanded(schema.parameters ?? {})), output: expanded(schema.output) }))
  // Which tools DECLARE the wrapper. Unwrapping keys off this rather than the returned value:
  // a tool whose own payload happens to be `{content: [...]}` is not wrapping anything, and
  // replacing its value with the joined text would change what it returns with nothing to say so.
  const envelopes = new Set(sorted.filter((schema) => mcpPayloadSchema(schema.output) !== null).map((schema) => schema.name))
  const { returns, params, declarations } = renderTypes(sorted)
  return { specs: sorted.map((schema) => toolSpec(schema, returns, params.get(schema.name) ?? new Map())), declarations, envelopes }
}

/**
 * `mcp__calendar__list_events` -> `{ server: 'calendar', tool: 'list_events' }`, matching the
 * kernel's own split. Only the first two separators are consumed: dsh's name is
 * `mcp__<serverName>__<rawName>` and a raw name may itself contain `__`.
 */
function splitMcp(name) {
  if (!name.startsWith('mcp__')) return null
  const rest = name.slice(5)
  const at = rest.indexOf('__')
  if (at <= 0 || at + 2 >= rest.length) return null
  return { server: rest.slice(0, at), tool: rest.slice(at + 2) }
}

/** Deterministic (lexicographic) order, so an unchanged tool set renders byte-identically. */
const by = (key) => (a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0)
const byName = by((spec) => spec.name)

/** Identity of one binding set, for skipping a rebind that would change nothing. Over the whole spec, not just the names: a tool can keep its name and change its description or its parameters — an MCP server reconnecting with a revised schema is the ordinary case — and hashing names alone left the kernel serving the old signature while the prompt, re-rendered from live schemas every turn, showed the new one. */
export const specsKey = (specs) => JSON.stringify(specs)

/**
 * The live interpreter's own account of itself, captured from the `ready` frame.
 *
 * The environment is unknown until this session's kernel is ready; another session's interpreter says nothing about where its packages are installed.
 */
function renderEnvironment(pythonEnv) {
  if (pythonEnv === undefined) return 'The session runs in its own Python interpreter.'
  const where = pythonEnv.venv ? `in the environment at \`${pythonEnv.prefix}\`` : `at \`${pythonEnv.executable}\``
  // No working directory here: dsh states it in its own section, and `installs there` must point at the environment named just before it — with the cwd in between, `there` read as the cwd, which is the one place an install does NOT land.
  // No install clause here either: the bullet list already carries it, and said it better — `installs there and imports immediately` never says immediately after WHAT, and reads as though the install does an import. Two statements of one fact is how the two drift. What this line is for is naming the environment; `nothing you install escapes` below already implies where an install goes.
  const head = `Python ${pythonEnv.version} ${where}. `
  // Only true on the throwaway-venv route. Under `config.python` the interpreter is one the user pointed at — often their own project venv — and every clause of the sentence below is false there, while the prompt still invites the model to install into it.
  return pythonEnv.disposable
    ? `${head}That environment is this session's alone — it inherits the base packages, nothing you install escapes to the project or to another session, and it is discarded when the session ends.`
    : `${head}This interpreter is NOT disposable: it was configured for this agent and an install persists in it, visible to everything else that uses it. Install only what the task needs.`
}

/**
 * Does this conversation have cells whose interpreter is gone, and has it not already been told?
 *
 * Read from the durable history because that is the only thing that outlives the event it has to detect: `kernels` is in memory, so a harness restart erases the evidence along with the interpreter, while the session log is replayed intact. This is also why `kernelFor`'s `restarted` flag cannot answer it — that one compares against a `previous` entry, and after a harness restart there is no `previous` at all. A restart is by far the more common case, too: restarting `dsh web` is routine, a cell refusing to yield is not.
 *
 * The "not already been told" half is what keeps repeated restarts quiet. The notice is committed to the log, so a plain "did we restart" test would append another one every time the session is reopened, however many times in a row, with nothing in between them. Comparing positions answers the question that actually matters: has anything run in the dead interpreter SINCE the last notice? If not, the standing notice still says everything true.
 */
export function needsRestartNotice(session, toolName, plugin) {
  const messages = session?.deriveMessages?.()
  if (messages === undefined) return false
  let lastCell = -1
  let lastNotice = -1
  messages.forEach((message, index) => {
    if ((message.content ?? []).some((block) => block?.type === 'tool-call' && block.name === toolName)) lastCell = index
    // Two vocabularies name the same producer: the released wrapper ({kind:'plugin', plugin})
    // and the v4 producer-owned kind (`plugin:<name>`). Either vocabulary counts as "already
    // told", otherwise a log carrying the old form would earn a duplicate notice on every reopen.
    // The bare `plugin` kind is deliberately NOT matched: it is a third spelling no emitter here
    // writes, and accepting it would let any producer named `plugin:<name>`-lessly pass as ours.
    //
    // Only `form:'notice'` says "already told". The image re-attach (deferContext below) carries
    // the same plugin source with NO form, and counting that too was a real miss: history
    // `python cell → image context` made the image overwrite the last-notice position, so after a
    // restart `lastCell > lastNotice` was false and the model was never told its interpreter died.
    // Every notice this plugin has ever written sets `form:'notice'` (0.3.x inlined it, today's
    // `noticeSource` does too), so the gate reads all released history correctly.
    const source = message.source
    const ours = source?.form === 'notice' && (source?.kind === 'plugin'
      ? source.plugin === plugin
      : source?.kind === `plugin:${plugin}`)
    if (ours) lastNotice = index
  })
  return lastCell > lastNotice
}

/** `keyword.kwlist + keyword.softkwlist` for the `requires-python = ">=3.12"` the kernel pins. */
const PY_KEYWORDS = new Set(['False', 'None', 'True', '_', 'and', 'as', 'assert', 'async', 'await', 'break', 'case', 'class', 'continue', 'def', 'del', 'elif', 'else', 'except', 'finally', 'for', 'from', 'global', 'if', 'import', 'in', 'is', 'lambda', 'match', 'nonlocal', 'not', 'or', 'pass', 'raise', 'return', 'try', 'type', 'while', 'with', 'yield'])

/**
 * The name Python can take for a raw MCP name, or the name itself when it already is one.
 *
 * dsh normalises over `[A-Za-z0-9_-]`, so `-` survives — and `-` is legal in no Python identifier.
 * `API-patch-block-children` was therefore reachable only through `getattr`, at every call site and
 * with no signature in this block at all; it was the most-dispatched tool of a 20-task benchmark
 * run. The kernel binds the fold alongside the raw name (`spellable` in `py/kernel.py`), so this
 * side may spell it. Only `-` folds: a keyword or a digit-leading name is unspellable for reasons
 * no substitution fixes, and those keep the `getattr` route.
 */
const fold = (name) => name.replace(/-/g, '_')

/**
 * The name a server is SHOWN under: its fold, unless another server already owns that spelling.
 *
 * Folding unconditionally emitted two `# __dsh__.tools.mcp.a_b` sections for a catalogue holding
 * both `a-b` and `a_b`, one of them spelling its calls against the wrong server. Mirrors
 * `canonical` in `py/kernel.py`, which keeps the two modules distinct for the same reason.
 */
const serverName = (server, grouped) => (fold(server) !== server && grouped.has(fold(server)) ? server : fold(server))

/** A name this block can put in an `import`, a `def`, or a `TypedDict` field. */
const isUsableName = (name) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !PY_KEYWORDS.has(name)

/** The 35 names a parameter genuinely cannot take — `keyword.kwlist`, verified to have 35 entries on 3.12, 3.13 and 3.14. The header's floor is open-ended, so a later release may add one; the suite catches that rather than this comment, by taking the list from the interpreter that is about to compile the block. The other four in {@link PY_KEYWORDS} are `keyword.softkwlist`: `_`, `case`, `match`, `type` — `def f(*, type: str)` compiles, and rejecting them cost a tool its whole signature over a parameter name as ordinary as `type`. They stay refused as TOOL names, where the block imports them and `type` would shadow the builtin for the rest of the session. (`type` only joined `softkwlist` in 3.12, which is where the header's floor is.) */
const PY_HARD_KEYWORDS = new Set([...PY_KEYWORDS].filter((word) => !['_', 'case', 'match', 'type'].includes(word)))

/**
 * Python 3.12 uses Unicode 15.0. Freeze XID data at that supported floor so a newer JS runtime cannot emit names an older kernel rejects. The final lookahead requires the actual end, including trailing newlines.
 * NFKC-stability also matters: source is normalised before parsing, so `def f(*, ﬁ=1)` declares `fi` and would send a different key to the tool.
 */
const PY_IDENTIFIER = new RegExp(String.raw`^(?:_|${xidStart.source})(?:${xidContinue.source})*(?![\s\S])`)
const isPyIdentifier = (name) => PY_IDENTIFIER.test(name) && name.normalize('NFKC') === name

/**
 * The name a parameter can be CALLED by, or `null` when Python has none to offer.
 *
 * A parameter name travels to the tool as a JSON key, so unlike a tool name this cannot simply be renamed: the kernel maps the spelling back before dispatch, and `raw` below is what it maps to. Two normalisations, mirroring the two shapes that occur: `-` is legal in an MCP name and in no identifier, and a hard keyword takes the trailing underscore Python programmers already write for it (PEP 8's `class_`).
 */
const paramName = (raw) => {
  if (isPyIdentifier(raw)) return PY_HARD_KEYWORDS.has(raw) ? `${raw}_` : raw
  const folded = fold(raw)
  return isPyIdentifier(folded) && !PY_HARD_KEYWORDS.has(folded) ? folded : null
}

/**
 * Spell every parameter of one tool, refusing any normalisation that would displace a sibling.
 *
 * The lesson from folding MCP names one level up: an alias must never take a name that something real answers to. A tool declaring both `file-path` and `file_path` keeps `file_path` meaning `file_path`, and the hyphenated one falls back to `**kwargs` rather than quietly stealing it.
 */
function spellParams(params) {
  const taken = new Set(params.map((p) => p.name))
  const claimed = new Set()
  return params.map((p) => {
    const name = paramName(p.name)
    if (name === null || name === p.name) return p
    // `raw` is the wire key, present only where the two differ — which is also how both halves tell a renamed parameter from one that simply cannot be spelled.
    if (taken.has(name) || claimed.has(name)) return p
    claimed.add(name)
    return { ...p, name, raw: p.name }
  })
}

/** Whether the block can put this parameter in a signature: it was renamed, or it needed no renaming. */
const isSpelled = (p) => p.raw !== undefined || paramName(p.name) === p.name

function overflowName(params) {
  let name = 'kwargs'
  while (params.some((p) => p.name === name)) name = `_${name}`
  return name
}

/** `mcp__calendar__list_events` -> `McpCalendarListEvents`, for naming that tool's declarations. */
const pascal = (name) => name.split(/[_\-]+/).filter(Boolean).map((part) => part[0].toUpperCase() + part.slice(1)).join('')

/** Names `build_bindings` refuses that do not already start with `_`. Mirrored from `py/kernel.py`; the two halves are checked against each other in the suite. */
const RESERVED_NAMES = new Set(['ToolCallError', 'mcp'])

/** Every `typing` symbol this block can emit, in the order the import line wants them. Alphabetical, so the filtered list needs no sort. */
const TYPING_SYMBOLS = ['Any', 'Literal', 'NotRequired', 'Protocol', 'TypedDict']

/** The three fixed landmarks in a `renderToolsSdkPy` block: what precedes the class declarations, what follows them, and what closes the member list. */
const ERROR_STUB = 'class ToolCallError(Exception):\n    toolName: str\n\n'
const PROTOCOL_HEAD = 'class Tools(Protocol):\n'
const PROTOCOL_TAIL = '\n\ntools: Tools'

/**
 * dsh's own Code Mode render, read back for the things `jsonSchemaToPy` cannot produce: a NAMED
 * `TypedDict` per object — on either side of the call — and the union of named branches a `oneOf`
 * output resolves to.
 *
 * `jsonSchemaToPy` is context-free and says so — "naming a `TypedDict` requires the render context
 * that `renderToolsSdkPy` supplies" — so with nowhere to hang a declaration it degrades every object
 * to `dict[str, Any]`. That is not an edge case: on a stock dsh catalogue it is the return type of
 * every tool but one, which erases exactly what a return annotation is here to say. `bash` resolves
 * to one of two shapes discriminated by a `kind` literal; flattened, the model cannot see there is a
 * discriminator, so it calls once and prints the result to find out — the turn this annotation
 * exists to remove. `renderType`, the context-carrying core, is not exported and its `src/` is not
 * shipped, so `renderToolsSdkPy` is the only door to it.
 *
 * The context is therefore borrowed rather than rebuilt, for both halves in ONE call — so dsh's own
 * collision suffixing settles a parameter class and an output class that would otherwise pick the
 * same name. Descriptions are dropped so the `Tools` body is exactly one line per tool. MCP envelopes
 * are unwrapped first, because the cell receives the payload and annotating the transport wrapper is
 * accurate and useless: the model then hand-writes `r["structuredContent"]["result"]`, and calls once
 * just to learn that.
 *
 * The parameter side arrives as a `<Tool>Args` wrapper, dsh's one-dict-per-call convention. This
 * block spells parameters out instead, so the wrapper is read for its members and then dropped,
 * while anything it references stays. Two shapes still degrade and fall back to `jsonSchemaToPy`: a
 * `oneOf` at any property collapses the whole args type, and so does a stray `$schema` key — which
 * is why `narrowed` runs on parameters too, not only on outputs.
 *
 * Reading generated text back is the seam, and it buys the alternative's absence: the `Literal`s,
 * nested classes, collision suffixes and Unicode identifier rules stay dsh's own instead of a second
 * JSON-Schema mapper drifting alongside them. Should a future dsh reshape the block, the lookups
 * miss and every tool falls back to `Any` — a visible annotation the suite asserts against, not a
 * silently wrong one.
 *
 * @returns the return annotation per tool name, the parameter annotations per tool name, and the class declarations both reference as text.
 */
function renderTypes(sorted) {
  const declared = (schema) => {
    const payload = mcpPayloadSchema(schema.output)
    // An envelope with no declared payload resolves to the text blocks joined, so it really is a `str`.
    return narrowed(payload === null ? schema.output : (payload ?? { type: 'string' }))
  }
  // Parameters go through `narrowed` for the same reason outputs do, plus one of their own: a `$schema` key — which real MCP catalogues carry — makes dsh degrade the WHOLE args type to `Any`, taking every sibling parameter's annotation down with it. Dropping it is the difference between `window: ReadArgsWindow` and `window: dict[str, Any]`.
  // `type: 'object'` is asserted rather than assumed: dsh degrades the WHOLE args type to `Any` without it, and a schema that declares `properties` is describing an object whether or not it says so — JSON Schema has no other reading. Third trigger of the same silent degradation, after a stray `$schema` and a `oneOf` at any property; the only one a caller hits by omission rather than by content. Spread first, so a schema that DOES declare a type keeps it.
  const asObject = (parameters) => ('properties' in parameters ? { type: 'object', ...parameters } : parameters)
  // Preserve literal values in generated annotations without exposing prompt interpolation markers.
  const text = renderToolsSdkPy(sorted.map((schema) => ({ name: schema.name, parameters: asObject(schema.parameters), output: declared(schema) })))
    .replace(/\{{2,}/g, (run) => run.replaceAll('{', '\\u007b'))
  const at = text.indexOf(ERROR_STUB)
  const to = text.indexOf(PROTOCOL_HEAD, at)
  const returns = new Map()
  const wrapperOf = new Map()
  for (const line of text.slice(to + PROTOCOL_HEAD.length, text.indexOf(PROTOCOL_TAIL, to)).split('\n')) {
    // Two shapes, because dsh routes a name Python cannot take to a subscript COMMENT rather than a
    // method. Both are read: this block reaches such a tool through `getattr`, so its return type is
    // as real as any other's.
    const method = / {4}async def ([^(]+)\(self, args: ([^)]+)\) -> (.+): \.\.\.$/.exec(line)
    if (method !== null) { returns.set(method[1], method[3]); wrapperOf.set(method[1], method[2]); continue }
    const subscript = / {4}# tools\[(".*")\]\(args: ([^)]+)\) -> (.+)$/.exec(line)
    if (subscript !== null) { const name = JSON.parse(subscript[1]); returns.set(name, subscript[3]); wrapperOf.set(name, subscript[2]) }
  }
  // `<Tool>Args` exists for dsh's calling convention — one `args` dict per call. This block spells
  // parameters out instead, so the wrapper is read for its members and then dropped, while anything
  // it REFERENCES (a nested object's own class) is declared separately and stays. Reading it back is
  // what makes `window: ReadArgsWindow` possible at all: `jsonSchemaToPy` is context-free and has
  // nowhere to hang a declaration, so on its own it degrades every parameter object to
  // `dict[str, Any]` — the same erasure #16 fixed on the return side, still standing on this one.
  const blocks = text.slice(at + ERROR_STUB.length, to).split('\n\n').filter((block) => block.trim() !== '')
  const wrappers = new Set(wrapperOf.values())
  const isWrapper = (block) => wrappers.has(/^class (\w+)\(TypedDict\):$/.exec(block.split('\n')[0])?.[1])
  const members = new Map()
  for (const block of blocks.filter(isWrapper)) {
    const fields = new Map()
    for (const line of block.split('\n').slice(1)) {
      const field = / {4}(\w+): (.+)$/.exec(line)
      // `NotRequired[...]` is what `required` already says here, and the signature spells optionality with a default instead.
      if (field !== null) fields.set(field[1], /^NotRequired\[(.+)\]$/.exec(field[2])?.[1] ?? field[2])
    }
    members.set(/^class (\w+)/.exec(block)[1], fields)
  }
  const params = new Map([...wrapperOf].map(([tool, wrapper]) => [tool, members.get(wrapper) ?? new Map()]))
  // DSH places field descriptions on the preceding line. Move them only after reading
  // the wrappers, so comments never become part of a Python type annotation.
  const declarations = blocks.filter((block) => !isWrapper(block)).join('\n\n').trimEnd()
    .replace(/^    # (.+)\n(    [\p{XID_Continue}]+: .+)$/gmu, '$2  # $1')
  return { returns, params, declarations }
}

/**
 * The prompt block. Signatures only, with the description carried as a real docstring the model can read with `read?` instead — so the resident prompt stays small and the detail is fetched on demand.
 */
export function renderToolsSection(schemas, streaming = false, pythonEnv) {
  const { specs, declarations } = toolSpecs(schemas)
  // MCP tools are named `mcp__<server>__<rawName>` over a `[A-Za-z0-9_-]` alphabet, so hyphens are routine — and legal nowhere in `import` or `def`. One such tool used to make the ENTIRE block a SyntaxError, so not a single line in it could be copied, with nothing saying why.
  //
  // A keyword is the same failure wearing a legal shape: `class` and `None` match the identifier pattern and then break `import` and `def` just as hard. `_` and the soft keywords (`match`, `case`, `type`) are in the list because they are legal identifiers everywhere EXCEPT where this block puts them.
  // MCP tools are grouped under one `mcp` binding instead of being listed individually. With a
  // hundred of them the import line was most of this block, and `mcp__calendar__list_events`
  // carried its server in the name at every call site; `mcp.calendar.list_events` says the same
  // thing once. The flat names stay bound — this is how they are PRESENTED, not what they are.
  const grouped = new Map()
  const plain = []
  for (const spec of specs) {
    const parts = splitMcp(spec.name)
    if (parts === null) { plain.push(spec); continue }
    if (!grouped.has(parts.server)) grouped.set(parts.server, [])
    grouped.get(parts.server).push({ ...spec, tool: parts.tool, server: parts.server })
  }
  const importable = plain.filter((spec) => isUsableName(spec.name))
  const awkward = plain.filter((spec) => !isUsableName(spec.name))
  // A server or tool whose name Python cannot take keeps its `getattr` route, one level deeper.
  const servers = [...grouped].filter(([server]) => isUsableName(serverName(server, grouped))).sort(by(([server]) => server))
  const oddMcp = [...grouped].flatMap(([server, tools]) =>
    (isUsableName(serverName(server, grouped)) ? tools.filter((t) => !isUsableName(fold(t.tool))) : tools).map((t) => ({ server, tool: t.tool, usableServer: isUsableName(serverName(server, grouped)) })))
  // Every tool renders as a module-level function now, so there is no `self` to splice in front and
  // no reserved name a parameter could collide with — `async def list(*, self: str)` is ordinary
  // Python. That collision guard, and the `head` parameter it read, went with the Protocol stubs.
  // `async def f(*, ) -> T` is still a SyntaxError, which is why a parameterless tool emits no `*`.
  // Escaped for the block to stay COMPILABLE, which matters more here than fidelity: one description carrying a `\"\"\"` or ending in a backslash would close its own docstring and take every tool below it with it — the failure class where one tool invalidates the whole block. Neither appears in a live catalogue; a future MCP server is not bound by that.
  // dsh-system-prompt has no literal `{{...}}` escape, so split whole runs of openers before tool prose enters a prompt section; pairwise replacement leaves a pair behind in odd runs.
  const escapePromptGroups = (doc) => doc.replace(/\{{2,}/g, (run) => [...run].join(' '))
  /** Escape prompt openers inside a quoted Python literal without changing the value it denotes. */
  const escapePromptLiteral = (text) => text.replace(/\{{2,}/g, (run) => run.replaceAll('{', '\\u007b'))
  const docstring = (doc) => {
    if (!doc) return ['    ...']
    const text = escapePromptGroups(doc.trim()).replaceAll('\\', '\\\\').replaceAll('"""', '\\"\\"\\"')
    // Split on every terminator Python's tokenizer honours, not just `\n`: CPython applies universal-newline translation to source, so a lone `\r` reaching the render becomes a real line break. Inside a COMMENTED MCP entry that break escapes the `# ` prefix and the rest of the description becomes live code.
    //
    // EXACTLY these three, which is narrower than it looks like it should be. `str.splitlines()` splits on eight more (`\v`, `\f`, `\x1c`-`\x1e`, `\x85`, `\u2028`, `\u2029`) and PCRE's `\R` on five of those — and every one of them stays INSIDE a `#` comment as far as the tokenizer is concerned, verified by compiling `# comment<ch>x = 1`. Widening to either would break descriptions apart at characters that never needed it.
    const lines = text.split(/\r\n?|\n/)
    return lines.length === 1 ? [`    """${lines[0]}"""`] : ['    """', ...lines.map((line) => `    ${line}`.trimEnd()), '    """']
  }
  // A `#` comment cannot span lines, so a description that carries newlines is collapsed rather than emitted: left alone its second line parses as code.
  const inline = (doc) => escapePromptGroups(doc.trim()).replace(/\s*(?:\r\n?|\n)\s*/g, ' ')
  const trailing = (doc) => (doc ? `  # ${inline(doc)}` : '')
  /** @returns the lines to emit, and — separately — the type expressions they spell, which is what the `typing` import is derived from. Kept apart because prose is now emitted too: a description mentioning "Any file" must not import `Any`. */
  const signature = (spec) => {
    const body = docstring(spec.doc)
    // One unspellable PARAMETER used to cost the tool its whole signature — `file-path` is routine one level up, so it is routine here. Now only that parameter goes to `**kwargs`, which is what the kernel has always done with it: the two halves show the same picture instead of the block being the vaguer one.
    const named = spec.params.filter((p) => isSpelled(p))
    const rest = spec.params.filter((p) => !isSpelled(p))
    const types = [spec.returns, ...named.map((p) => p.type), ...(rest.length === 0 ? [] : ['Any'])]
    // `async def f(*, ) -> T` is still a SyntaxError, which is why a parameterless tool emits no `*`.
    if (spec.params.length === 0) return { lines: [`async def ${spec.name}() -> ${spec.returns}:`, ...body], types }
    // One parameter per line, so each can carry what it MEANS beside what it is: `queries` is `list[str]` either way, and only the comment says 1–4 of them.
    // Escape the type here too: when the args wrapper degrades, every parameter type comes from the context-free `jsonSchemaToPy` fallback, which never passes through `renderTypes`.
    const fields = named.map((p) => `    ${p.name}: ${escapePromptLiteral(p.type)}${p.required ? '' : ' = ...'},${trailing(p.doc)}`)
    // Named, because nothing else lists them and a required argument the model never sees is one the host rejects it for. `**kwargs` takes no trailing comma, and a lone `*` before it is a SyntaxError — hence the two shapes below.
    if (rest.length > 0) {
      // The overflow must not collide with a parameter that is really called `kwargs`, or the block stops compiling — for every tool, not just this one. Same rule the kernel uses for its own overflow, so the two agree without coordinating.
      const overflow = overflowName(named)
      // Spelled the way the named fields above are, and the way the kernel spells the same list into `<tool>?` — `'a b': str, 'c d': int = ...`. Names alone said WHICH arguments have to go through `**kwargs` but not which the tool cannot run without, so the two halves disagreed about the one thing the note exists to prevent. Deliberately not folded into `types`: this is a comment, and a `Literal` mentioned in one must not pull a `typing` import, for the same reason a description mentioning `Any` must not.
      // Literal values keep their meaning through Python string escapes while avoiding the host's prompt-variable syntax.
      fields.push(`    **${overflow}: Any  # spell as dict keys: ${rest.map((p) => `${escapePromptLiteral(JSON.stringify(p.name))}: ${escapePromptLiteral(p.type)}${p.required ? '' : ' = ...'}${p.doc ? ` (${inline(p.doc)})` : ''}`).join(', ')}`)
    }
    const open = named.length === 0 ? [`async def ${spec.name}(`] : [`async def ${spec.name}(`, '    *,']
    return { lines: [...open, ...fields, `) -> ${spec.returns}:`, ...body], types }
  }
  // `ToolCallError` leads the import because the instructions tell the model to catch it; without it here the natural `except ToolCallError` NameErrors on the failure path, masking the tool failure it was meant to handle. It also keeps the line valid when no tool is importable.
  // The declarations are stubs, not runtime objects — nothing constructs them — so the import line
  // lists exactly what the render used. `Any` has always been reachable from a signature
  // (`**kwargs: Any`, and any degraded annotation) and was never imported at all.
  // One section per MODULE, because that is what these are. `mcp` and each server under it are real
  // modules (`__dsh__.tools.mcp.exa`), so their tools are plain functions: attribute access on a
  // module goes nowhere near the descriptor protocol and binds nothing. The block used to render
  // them as `class _McpExa(Protocol)` with `async def web_search(self, ...)`, on a comment claiming
  // `mcp` was an INSTANCE — true before the grouping became a package, false ever since, and the
  // rendering was never revisited. `mcp.exa.web_search?` shows `(*, query: str) -> str` with no
  // `self`, so the block was contradicting the interpreter the model can just ask.
  const listing = (header, specs) => (specs.length === 0 ? [] : ['', `# ${header}`, ...specs])
  const nativeSigs = importable.map((spec) => signature(spec))
  // A blank line between definitions, or a docstring runs straight into the next `async def`.
  const spaced = (blocks) => blocks.flatMap((block, index) => (index === 0 ? block : ['', ...block]))
  const nativeBlock = listing(TOOLS_MODULE, spaced(nativeSigs.map((sig) => sig.lines)))
  // Rendered exactly like the native ones. These names are not bound at the top level — only `mcp`
  // is — and the header above each section is what says so, the same way it does for `__dsh__.tools`.
  // Commenting them out was meant to stop a bare `async def read(...)` from shadowing the imported
  // `read`, but the native section is bare too and shadows it just as thoroughly: running this block
  // is not something the shape of the MCP half can make safe. It is a signature listing, read for
  // the signatures.
  // A server whose every tool name Python refuses gets no section: nothing here would be callable
  // as written, and the `getattr` line below is where those tools actually live.
  const mcpSigs = servers.flatMap(([server, tools]) => tools.filter((t) => isUsableName(fold(t.tool))).sort(by((t) => t.tool))
    .map((t) => ({ server, ...signature({ ...t, name: fold(t.tool) }) })))
  const mcpBlock = servers.flatMap(([server]) =>
    listing(`${TOOLS_MODULE}.mcp.${serverName(server, grouped)}`, spaced(mcpSigs.filter((sig) => sig.server === server)
      .map((sig) => sig.lines))))
  const signatures = nativeBlock.concat(mcpBlock)
  const classes = declarations === '' ? [] : ['', ...declarations.split('\n')]
  // Whatever the emitted lines actually spell, rather than a condition per symbol: the conditions
  // were three and the symbols four, so a `Literal` — which a `const` output or parameter renders
  // and nothing here predicts — reached the block with no import and made it a `NameError`.
  // Whole identifiers only: `AnyReportOutput` is a class name, not a use of `Any`.
  const spelled = classes.concat(nativeSigs.concat(mcpSigs).flatMap((sig) => sig.types))
  const typing = TYPING_SYMBOLS.filter((symbol) => spelled.some((line) => new RegExp(`\\b${symbol}\\b`).test(line)))
  const lines = [
    streaming ? STREAMING_INSTRUCTIONS : INSTRUCTIONS,
    '',
    renderEnvironment(pythonEnv),
    '',
    '```python',
    ...(typing.length === 0 ? [] : [`from typing import ${typing.join(', ')}`]),
    // `grouped`, not `servers`: a server whose own name Python refuses has no Protocol stub, but its
    // tools are still reached through `mcp` — the `getattr` line below names it. Keyed on the stubs,
    // a catalogue of nothing but such servers advertised `getattr(getattr(mcp, …))` without ever
    // importing `mcp`. The kernel binds it whenever an MCP tool exists, which is this condition.
    `from __dsh__.tools import ToolCallError${grouped.size === 0 ? '' : ', mcp'}${importable.map((spec) => `, ${spec.name}`).join('')}`,
    ...classes,
    ...signatures,
    '```',
  ]
  if (oddMcp.length > 0) {
    lines.push('', `Under \`mcp\`, but not valid Python identifiers — reach these with \`getattr\`: ${oddMcp.map(({ server, tool, usableServer }) => (usableServer ? `\`getattr(mcp.${server}, ${JSON.stringify(tool)})\`` : `\`getattr(getattr(mcp, ${JSON.stringify(server)}), ${JSON.stringify(tool)})\``)).join(', ')}.`)
  }
  if (awkward.length > 0) {
    lines.push('', `Not valid Python identifiers — reach these with \`getattr\`: ${awkward.map((spec) => `\`getattr(__dsh__.tools, ${JSON.stringify(spec.name)})\``).join(', ')}.`)
  }
  // The section headers ARE the module paths now, so the sentence that used to advertise the import
  // form says nothing the block does not already show. It was measured at zero uses across 22 trials
  // and 6300 cells while it was a trailing note; whether a header does better is the open question,
  // but paying for both is not.
  const example = servers.flatMap(([server, tools]) => tools.filter((t) => isUsableName(fold(t.tool))).map((t) => [serverName(server, grouped), fold(t.tool)])).at(0)
  if (example !== undefined) {
    lines.push('', `A section header is the module: \`from ${TOOLS_MODULE}.mcp.${example[0]} import ${example[1]}\` and \`mcp.${example[0]}.${example[1]}\` reach the same function.`)
  }
  // Naming the second level matters once the grouping exists: `dir(__dsh__.tools)` shows `mcp`,
  // not the hundred tools under it, so a model told only the first level reads a real catalogue as
  // a broken mount.
  lines.push('', `Each is a real function: ${streaming ? '`help(name)`' : '`name?`'} shows its full description, \`dir(__dsh__.tools)\` lists them${servers.length === 0 ? '' : ', and `dir(mcp)` / `dir(mcp.<server>)` the ones under `mcp`'}.`)
  return lines.join('\n')
}

/** Flatten model-facing content blocks when an MCP result has no structured payload. */
function contentText(content) {
  if (!Array.isArray(content)) return ''
  return content.filter((block) => block?.type === 'text').map((block) => block.text).join('\n\n')
}

/** @internal exported for the suite. The program-visible reply for one completed sub-call. */
export function toolCallReply(outcome, unwrapMcp = false) {
  if (outcome.isError) return { ok: false, message: outcome.error.message }
  const unwrapped = unwrapMcp ? mcpPayload(outcome.value) : undefined
  return { ok: true, value: unwrapped === undefined ? outcome.value : unwrapped.value }
}

/**
 * Shape one finished cell into the model's observation.
 *
 * Tagged sections rather than one blob: with stdout, stderr, a return value and a traceback all possible at once, the model needs to know which is which. A bare successful value stays bare — the common case should not be noisy.
 *
 * Deliberately UNBOUNDED. `dsh-spill-policy` is a `tools/post-execute` waterfall over every tool, and at its configured `maxInlineBytes` it saves the full result to `ctx.spillStore` and hands the model a head/tail preview plus the path to `read` or `grep`. Eliding here would run FIRST and lose those bytes for good: the spill artifact holds what the tool returned, not what it had.
 */
function renderCell(result) {
  const sections = []
  const add = (tag, value) => {
    const text = (value ?? '').trim()
    if (text.length > 0) sections.push(`<${tag}>${text.includes('\n') ? `\n${text}\n` : text}</${tag}>`)
  }
  if (result.ok && !result.stdout.trim() && !result.stderr.trim() && !result.note) {
    return result.repr ?? '[[ execution successful, no output ]]'
  }
  add('stdout', result.stdout)
  add('stderr', result.stderr)
  if (result.ok) add('return', result.repr)
  else add('traceback', result.error ?? 'cell failed')
  add('note', result.note)
  return sections.join('\n') || '[[ execution successful, no output ]]'
}

/**
 * The hand-written prose that reaches `ctx.systemPrompt.section({text})` verbatim.
 *
 * dsh-system-prompt reads `{{` in section text as a variable reference, and a malformed one throws during ASSEMBLY — which takes down every session on the preset rather than degrading one prompt. The per-tool prose inside the sdk section is escaped by `escapePromptGroups` on its way through the renderer; these literals have no such pass, so they are asserted brace-free at mount instead, keeping the text the one thing a reader of the source can trust.
 *
 * `ORCHESTRATION` and `INSTRUCTIONS` are the ones carrying Python that shows JSON shapes, where an f-string's doubled literal brace is the easy mistake. `RESTART_NOTICE` is deliberately absent: it is injected as a transcript message, which never passes through `interpolate`.
 *
 * Exported so the suite can put each one through the real renderer, rather than restating the check.
 */
export const HAND_WRITTEN_PROSE = [
  { label: 'code-only', text: EXCLUSIVE_RULE },
  { label: 'sdk', text: INSTRUCTIONS },
  { label: 'streaming-sdk', text: STREAMING_INSTRUCTIONS },
  { label: 'orchestration', text: ORCHESTRATION },
]

export const name = PLUGIN_NAME
export const inject = ['tools', 'systemPrompt', 'sandboxPolicy', 'subprocess']

/**
 * The tool name the browser card registers for.
 *
 * Client bundles are composed once per package into a static boot graph — there is no per-session config channel — so the slot key cannot follow a configured `toolName`. Renaming the tool is supported; it just falls back to the generic row, and saying so beats letting the card vanish silently.
 */
const CARD_TOOL_NAME = 'python'

export async function apply(ctx, config = {}) {
  // The uiOnly row loads the browser bundle; execution belongs to the selected composition.
  if (config.uiOnly === true) return
  if (config.streaming !== undefined && typeof config.streaming !== 'boolean') throw new TypeError('streaming must be a boolean')
  if (config.respectToolConcurrency !== undefined && typeof config.respectToolConcurrency !== 'boolean') throw new TypeError('respectToolConcurrency must be a boolean')
  const services = ['sessions', 'sessionProjections', 'llm']
  // Full hosts keep admission ready even when the settings provider loads after the preset. Minimal compositions retain whole-cell execution.
  const canInherit = pipelineApi && (config.mode ?? 'code') === 'code' && services.every(name => ctx.get(name))
  if (config.streaming === false || config.streaming === undefined && !canInherit) return mount(ctx, config)
  if (!pipelineApi) throw new Error('Streaming requires DSH 0.2.2 or later')
  if ((config.mode ?? 'code') !== 'code') throw new Error('Streaming requires mode: code')
  // Keep registrations and workers inside the required services' lifetime, including replacement during HMR.
  await ctx.inject(services, async (ctx) => {
    const { createStreaming } = await import('./streaming.js')
    ctx.fiber.assertActive()
    const streaming = await createStreaming(ctx, { toolName: config.toolName ?? 'python', enabled: () => readStreaming(ctx, config) })
    ctx.fiber.assertActive()
    mount(ctx, config, streaming)
  })
}

function mount(ctx, config, streaming) {
  const toolName = config.toolName ?? 'python'
  // 'code' (default): `python` is the only directly callable tool — full CodeAct. 'both': the native schemas stay too, which is handy while debugging a composition.
  const exclusive = (config.mode ?? 'code') === 'code'
  if (toolName !== CARD_TOOL_NAME) {
    console.warn(`[dsh-py-codeact] toolName is ${JSON.stringify(toolName)}; the CodeAct card only renders for ${JSON.stringify(CARD_TOOL_NAME)}, so this tool falls back to the generic row`)
  }
  let warnedNoSession = false
  const kernels = new Map()
  const retired = new Map()
  const cellSources = new WeakMap()
  const cellResults = new WeakMap()

  if (tools.TOOL_ABORTED) ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    if (!exec.signal.aborted || result.isError || decision.kind !== 'accept') return decision
    if (!cellResults.has(exec.token) && streaming?.projectContent?.(exec) === undefined) return decision
    // Cancellation can arrive while a policy awaits. Preserve its accepted output, never the pre-policy capture.
    if (Object.hasOwn(decision, 'value') && (typeof decision.value !== 'string' || Object.hasOwn(decision, 'content'))) return decision
    const content = Object.hasOwn(decision, 'value') ? [{ type: 'text', text: decision.value }] : decision.content ?? result.content
    return { kind: 'block', feedback: [...content, { type: 'text', text: 'InterruptedError: the harness cancelled this cell. Earlier effects remain.' }],
      additionalContexts: [...result.additionalContexts ?? [], ...decision.additionalContexts ?? []] }
  }, { prepend: true })

  ctx.on('dispose', async () => {
    const entries = new Set(kernels.values())
    await Promise.all([...retired.values(), ...[...entries].map(retire)])
    retired.clear()
  })

  ctx.on('session/event', async (session, event) => {
    if (event.type !== 'sandbox/mode') return
    const entry = kernels.get(session.id)
    if (entry === undefined) return
    await retire(entry)
  })

  ctx.on('session/disposed', async (session) => {
    const entry = kernels.get(session.id)
    if (entry !== undefined) await retire(entry)
    else await retired.get(session.id)
    retired.delete(session.id)
  })

  /**
   * The tools ONE agent can see. The scope argument is not optional in practice: omitting it yields the global view, which in a preset composition holds only host-registered tools — the preset's own `read`/`bash`/etc. live in the agent scope and would silently go missing.
   */
  // 0.2.3-alpha.3 replaced the executor seam (`setExecutor`) with a root registry (`setRoot`). The root lists only
  // `python` to the model while still resolving every registration for nested calls.
  const rootHost = typeof ctx.tools.setRoot === 'function'
  const own = new Map()
  const root = rootHost ? {
    registrations: undefined,
    register(tool) { own.set(tool.name, tool); return () => { if (own.get(tool.name) === tool) own.delete(tool.name) } },
    include(registry) { root.registrations = registry; return () => { if (root.registrations === registry) root.registrations = undefined } },
    get(name, scope) { return own.get(name) ?? root.registrations?.get(name, scope) },
    getAll(scope) { return [...own.values(), ...(root.registrations?.getAll(scope) ?? [])].filter((definition) => definition.name === toolName) },
    list(scope) { return root.registrations?.getAll(scope) ?? [] },
  } : undefined
  // Preserve output schemas: the model-facing schemas() projection drops them. New hosts expose definitions; old hosts expose sdkSchemas.
  // Exclusive mode keeps its own root; `mode: both` leaves the host's root in place and reads that instead.
  const definitionsOf = (scope, step) => !rootHost ? ctx.tools.definitions(scope, step) : exclusive ? root.list(scope) : ctx.tools.getAll(scope)
  const visibleSchemas = (scope, step) => (ctx.tools.sdkSchemas && !rootHost ? ctx.tools.sdkSchemas(scope) : definitionsOf(scope, step).map((definition) => ({ ...tools.projectToolSchema(definition, true), output: definition.output.schema }))).filter((schema) => schema.name !== toolName && !(streaming && schema.name === streaming.streamToolName))
  // New hosts reserve tools.execute for batches; nested calls still need the shared policy/guard pipeline.
  const pipeline = pipelineApi && (rootHost
    ? new pipelineApi.ToolExecutionPipeline(ctx, { get: (name, scope) => ctx.tools.get(name, scope) })
    : new pipelineApi.ToolExecutionPipeline(ctx))
  // Legacy hosts expose no public staged pipeline, so their complete invocations stay serial.
  // New hosts retain parent/root identities through the public stages instead of rebuilding batch calls.
  const subcallPipeline = pipeline ?? {
    executionMode: () => ({ kind: 'exclusive' }),
    prepare: async (exec) => ({ kind: 'dispatch', exec }),
    dispatch: async (exec) => ({ result: await ctx.tools.execute(exec) }),
    complete: async (_exec, outcome) => outcome.result,
  }

  ctx.systemPrompt.section({
    name: 'py-codeact:sdk',
    order: SDK_SECTION_ORDER,
    text: (assembly) => {
      const kernel = kernels.get(assembly.agent?.session.id ?? assembly.scope?.session?.id)?.kernel
      const step = assembly.toolStep ?? assembly.toolSet
      return renderToolsSection(visibleSchemas(assembly.scope, step), streaming?.isEnabled(assembly.scope, step) ?? false, kernel?.alive ? kernel.pythonEnv : undefined)
    },
  })

  for (const { label, text } of HAND_WRITTEN_PROSE) {
    const run = /\{{2,}/.exec(text)
    if (run !== null) throw new Error(`dsh-py-codeact: the ${label} section contains "${run[0]}", which dsh-system-prompt parses as a variable reference`)
  }

  // Empty string where no delegation tool is mounted, the way `dsh-tool-subagent` blanks its own `tool:subagent` section: a section describing a fan-out the model has no way to perform is several hundred characters of standing misdirection.
  ctx.systemPrompt.section({
    name: 'py-codeact:orchestration',
    order: ORCHESTRATION_SECTION_ORDER,
    text: (assembly) => (hasDelegationTool(visibleSchemas(assembly.scope, assembly.toolStep ?? assembly.toolSet)) ? ORCHESTRATION : ''),
  })

  // Injected at the seam rather than carried as a prompt section, because the position IS the information: everything above the notice ran in an interpreter that no longer exists, everything below runs in the new one. A section states the fact but cannot say where the boundary fell — and the model reads the transcript in order.
  ctx.on('agent/created', ({ agent }) => {
    // `agent/created` also fires for `compact` and `clear`, where the interpreter is very much alive — and a resume inside the SAME process finds its kernel still running. Only an actually-absent interpreter means the bindings died.
    if (kernels.get(agent.session.id)?.kernel.alive === true) return
    if (!needsRestartNotice(agent.session, toolName, PLUGIN_NAME)) return
    agent.inject(createUserMessage({
      content: [{ type: 'text', text: RESTART_NOTICE }],
      source: noticeSource(agent.session, 'dsh restarted — the Python session is gone'),
    }))
  })

  if (exclusive) {
    ctx.systemPrompt.section({ name: 'py-codeact:code-only', order: RULE_SECTION_ORDER, text: EXCLUSIVE_RULE })

    // Restrict model-facing schemas without hiding the capabilities needed by nested Python calls.
    if (pipeline) {
      if (rootHost) ctx.effect(() => ctx.tools.setRoot(root))
      else ctx.effect(() => ctx.tools.setExecutor({
        describe: (definitions) => ({ schemas: definitions.filter((definition) => definition.name === toolName).map((definition) => tools.projectToolSchema(definition, false)) }),
        async execute(input) {
          let contexts = []
          const complete = (batch) => contexts.length ? { ...batch, additionalContexts: [...contexts, ...batch.additionalContexts] } : batch
          try {
            const batch = await pipelineApi.executeToolBatch(input, pipeline, () => 1).finally(async () => {
              if (input.log) contexts = await streaming?.settleBatch?.(input) ?? []
            })
            return complete(batch)
          } catch (error) {
            if (contexts.length && error instanceof tools.ToolBatchExecutionError) throw new tools.ToolBatchExecutionError(error.cause, complete(error.partial))
            throw error
          }
        },
      }))
    } else ctx.on('system-prompt/assemble', async (assembly, _context, next) => {
      const result = await next()
      result.tools = result.tools.filter((schema) => schema.name === toolName)
      return result
    })

    // Presentation alone is not enforcement: a model that recalls a tool from earlier context can still emit a direct call. Deny it and name the route back, the way Code Mode's own denial does — a bare rejection reads as a broken deployment. Sub-dispatches carry `parent` and are exempt.
    ctx.effect(() => ctx.tools.guard((execution) => {
      if (execution.name === streaming?.streamToolName && streaming?.has(execution.arguments?.streamId, execution.callId, execution.agent)) return undefined
      if (execution.parent !== undefined || execution.name === toolName) return undefined
      return `only \`${toolName}\` is callable directly — call \`${execution.name}\` from inside a \`${toolName}\` cell instead: \`from __dsh__.tools import ${execution.name}\``
    }))
  }

  /** Settle every sub-call a shell still has in flight, so each one's log lands before the cell does. */
  async function drainDispatches(entry, shell) {
    const busy = entry.busy.get(shell)
    if (busy === undefined) return
    // `execute` aborts the shell's controller before draining, so a settled cell submits nothing new and this only shrinks.
    while (busy.size > 0) await Promise.allSettled([...busy])
  }

  function retire(entry) {
    // Abort approvals and bridged calls immediately, then join both their settlements and the entire process range before reusing any alias.
    for (const cell of entry.cells.values()) cell.abort(new Error('python kernel retired'))
    const closed = Promise.all([Promise.resolve().then(() => entry.kernel.dispose({ force: true })), ...[...entry.busy.keys()].map((shell) => drainDispatches(entry, shell))])
    for (const [shell, candidate] of kernels) if (candidate === entry) { kernels.delete(shell); retired.set(shell, closed) }
    return closed
  }

  /**
   * Hold one sub-call open for the shell's drain, then hand off. Code Mode's `run_code` tracks its
   * dispatches the same way, and for the same reason: `execute` waits here before releasing the slot.
   */
  function dispatch(entry, name, args, from, onState) {
    return trackDispatch(entry, from, dispatchOnce(entry, name, args, from, onState))
  }

  function trackDispatch(entry, from, flight) {
    const busy = entry.busy.get(from) ?? new Set()
    entry.busy.set(from, busy)
    busy.add(flight)
    const done = () => {
      busy.delete(flight)
      if (busy.size === 0) entry.busy.delete(from)
    }
    flight.then(done, done)
    return flight
  }

  async function appendDispatchLog(session, event, trace, exec, outcome) {
    if (session === undefined) return
    const original = outcome.content
    let content = original
    if (typeof ctx.waterfall === 'function') {
      try {
        // Hooks own only a log copy. Even a listener mutating its input before throwing cannot corrupt the fallback or the program's reply.
        const working = structuredClone(original)
        const dispatch = { exec, agent: exec.agent, subCallId: trace.subCallId, name: trace.name, isError: outcome.isError, content: working }
        content = await ctx.waterfall(scopeTarget(ctx.tools, exec.agent), 'tools/ptc-dispatch-log', dispatch, () => Promise.resolve(working))
      } catch (error) {
        ctx.logger?.warn(`python: ptc-dispatch-log listener failed for ${trace.name}: ${error?.message ?? error}; logging the original settled content`)
      }
    }
    session.append(event, { ...trace, isError: outcome.isError, content, ...(outcome.error?.info === undefined ? {} : { error: outcome.error.info }), ...(outcome.meta === undefined ? {} : { meta: outcome.meta }) })
  }

  /**
   * Dispatch one bridged call under the cell running in the SHELL that made it. The kernel outlives any single execution, so the parent token, root id, and signal are read from the live slot rather than captured at kernel construction.
   */
  async function dispatchOnce(entry, name, args, from, onState) {
    const exec = entry.current.get(from)
    // Reachable two ways: a task the model detached with `create_task` calling a tool after its cell returned, and a genuinely unknown shell. Both are the same answer — there is no turn to attribute the call to, and no signal to cancel it with.
    if (exec === undefined) return { ok: false, message: `no cell is running in this shell — a tool call has to happen while a cell is on the stack, so a task detached with create_task cannot make one after its cell returned. Await it inside a cell instead.` }
    const cell = entry.cells.get(from)
    // The cell settled and this call only just arrived: `execute` is draining, so there is no turn left to log into and no approval worth spending. Refuse it before `-start` exists, rather than let the harness run a body nothing can account for.
    if (cell === undefined || cell.signal.aborted) return { ok: false, message: `the cell this call came from has settled — ${name} was not dispatched. Await it inside the cell instead.` }
    if (cell.scheduler) onState?.('queued')
    const subCallId = `${exec.callId}:py:${randomUUID()}`
    // `agent.session` is the same handle Code Mode's bridge logs through. Not optional-chained into silence: without it the sub-call still runs but leaves no SUBTOOL row, and a trace that quietly stops appearing is worse than a noisy one.
    const session = exec.agent?.session
    if (session === undefined && !warnedNoSession) {
      warnedNoSession = true
      console.warn(`[dsh-py-codeact] no agent on execution ${exec.callId}: sub-calls will run but not appear as SUBTOOL rows`)
    }
    const trace = { rootCallId: exec.rootCallId, parentCallId: exec.callId, subCallId, name, arguments: args }
    // V3 rejects the old Code Mode tags even though their payload is unchanged. Older hosts in our peer range still require them.
    const dispatchEvent = session?.header?.version >= 3 ? 'tool/ptc-dispatch' : 'tool/code-dispatch'
    let started = false

    // Every outcome has to emit the terminal event, throws included: if `ctx.tools.execute` rejects rather than returning `{isError:true}` (an abort, a policy wrapper throwing), the Python side is still answered, but the SUBTOOL row would sit in the trajectory as "running" forever.
    try {
      const input = {
        callId: CallId(subCallId),
        rootCallId: exec.rootCallId,
        name,
        arguments: args,
        agent: exec.agent,
        ...(rootHost ? {} : { toolSet: exec.toolSet }),
        parent: exec.token, // marks this as a transport sub-dispatch, not a model-direct call
        signal: cell.signal,
      }
      const start = () => {
        onState?.('started')
        started = true
        session?.append(`${dispatchEvent}-start`, trace)
      }
      const complete = (outcome) => {
        // Images and deferred context return through the parent cell after post-execute policy.
        if (!outcome.isError && contentHasImage(outcome.content ?? [])) {
          exec.deferContext(createUserMessage({ content: outcome.content, source: pluginSource(exec.agent?.session) }))
        }
        for (const context of outcome.additionalContexts ?? []) exec.deferContext(context)
        if (outcome.additionalContexts?.length) streaming?.recordContexts?.(exec, outcome.additionalContexts)
        if (outcome.concludesTurn) exec.concludeTurn()
        // Logging can spill or wait on storage. Reply now; the cell drains this work before closing its turn.
        const log = appendDispatchLog(session, dispatchEvent, trace, exec, outcome)
        trackDispatch(entry, from, cell.scheduler?.trackLog(log) ?? log)
        return toolCallReply(outcome, entry.envelopes.get(from)?.has(name))
      }
      if (cell.scheduler) return await cell.scheduler.run(input, start, complete)
      // The default retains immediate dispatch and replies as each body finishes.
      start()
      const prepared = await subcallPipeline.prepare(input)
      return complete(await subcallPipeline.complete(prepared.exec, prepared.kind === 'dispatch' ? await subcallPipeline.dispatch(prepared.exec) : prepared))
    } catch (error) {
      if (started) {
        const log = appendDispatchLog(session, dispatchEvent, trace, exec, { isError: true, content: [{ type: 'text', text: String(error?.message ?? error) }] })
        trackDispatch(entry, from, cell.scheduler?.trackLog(log) ?? log)
      }
      throw error
    }
  }

  // A session owns its process: a blocking cell or hard interrupt must not stall or kill another session.
  async function kernelFor(exec, specs) {
    const session = exec.agent?.session
    const shell = session?.id ?? exec.agent?.id ?? 'main'
    // Session events are notifications, so a new cell must explicitly join the old process range's teardown.
    if (retired.has(shell)) await retired.get(shell)
    const policyService = ctx.get ? ctx.get('sandboxPolicy') : ctx.sandboxPolicy
    if (policyService === undefined) throw new Error('python: sandboxPolicy is required to resolve the kernel execution policy')
    const subprocess = ctx.get ? ctx.get('subprocess') : ctx.subprocess
    if (subprocess === undefined) throw new Error('python: a subprocess provider is required to own the kernel process range')
    const policy = policyService.resolve(session === undefined ? {} : { session })
    const keyOf = (policy) => JSON.stringify([policy.mode, policy.workspaceRoot, policy.sessionId ?? shell])
    const policyKey = keyOf(policy)
    const directories = ctx.get ? ctx.get('workingDirectory') : ctx.workingDirectory
    const cwd = session === undefined ? process.cwd() : directories === undefined ? session.header.cwd : await directories.ensure(exec.agent, exec.signal)
    const prior = kernels.get(shell)
    if (prior !== undefined && (prior.policyKey !== policyKey || prior.kernel.cwd !== cwd)) {
      await retire(prior)
    }
    const previous = kernels.get(shell)
    if (previous !== undefined) {
      try {
        await previous.started
        if (previous.kernel.alive && previous.policyKey === policyKey && previous.kernel.cwd === cwd) {
          await previous.kernel.start(specs, shell) // no-op once this shell exists
          return { entry: previous, shell, restarted: retired.delete(shell) || (prior !== undefined && prior !== previous) }
        }
      } catch { /* it never came up — fall through and replace it */ }
    }
    const entry = { kernel: undefined, policyKey, current: new Map(), cells: new Map(), busy: new Map(), sent: new Map(), envelopes: new Map(), started: undefined }
    entry.kernel = new PythonKernel({
      subprocess,
      command: config.command ?? (config.python === undefined ? undefined : [config.python, KERNEL_PY]),
      cwd,
      prepareSpawn: async (argv) => {
        exec.signal?.throwIfAborted()
        if (keyOf(policyService.resolve(session === undefined ? {} : { session })) !== policyKey) throw new Error('python: sandbox policy changed during kernel startup; retry the cell')
        if (policy.mode === 'danger-full-access') return argv
        const sandbox = ctx.get ? ctx.get('sandbox') : ctx.sandbox
        if (sandbox === undefined) throw new Error('python: a sandbox provider is required for confined execution')
        const confined = await sandbox.confine(argv, policy, exec.signal)
        exec.signal?.throwIfAborted()
        return confined.argv
      },
      env: config.inheritEnv === true ? process.env : undefined,
      ephemeralEnv: config.ephemeralEnv !== false,
      hardInterruptMs: config.hardInterruptMs,
      onCall: (name, args, from, onState) => dispatch(entry, name, args, from, onState),
    })
    entry.started = entry.kernel.start(specs, shell)
    kernels.set(shell, entry)
    await entry.started
    // A kernel replaced mid-conversation (an unyielding cell got killed) is the one case `agent/session-start` cannot cover: no session began, so nothing fires. The observation prefix carries it instead, at the exact cell that noticed.
    return { entry, shell, restarted: retired.delete(shell) || prior !== undefined }
  }

  const pythonTool = defineTool({
    name: toolName,
    projectContent(exec, result) {
      const projected = streaming?.projectContent?.(exec)
      if (projected !== undefined) return projected
      const cell = cellResults.get(exec.token ?? exec)
      // DSH replaces a returned observation on cancellation; restore it before output policies run.
      if (cell && tools.TOOL_ABORTED && result.error?.info?.code === tools.TOOL_ABORTED) return cell.ok ? [...cell.content, ...result.content] : cell.content
    },
    description: streaming ? 'Run Python in a persistent session. Imports, variables, and open handles survive between calls. Top-level await works. Other tools are awaitable functions in __dsh__.tools. Follow the SDK instructions for the current execution mode; earlier effects survive errors, so do not replay a failed call.' :
      'Run one cell in a persistent IPython session. State (imports, variables, open handles) survives between calls. Top-level `await` works and a trailing expression is echoed. Every other harness tool is an awaitable in the `__dsh__.tools` module — `from __dsh__.tools import read`, then `await read(...)`. Only the cell output and its final expression return to you. A successful tool result containing an image is attached after the run so you can inspect it on the next step.',
    parameters: {
      // Put the card title first so models can send it before the source. Argument decoding still accepts either order.
      description: { type: 'string', required: true, description: 'Short summary of what this cell does.' },
      code: { type: 'string', required: true, description: 'Python source for this cell.' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    // Cells mutate the session's namespace, so they remain exclusive ordering barriers within that session.
    async execute(args, exec) {
      const streamed = streaming?.join?.(exec, args)
      if (streamed !== undefined) return await streamed
      // A denied, cancelled or still-unwinding streamed cell holds the kernel; the next whole cell is otherwise answered
      // `kernel busy`. The admission's own inner dispatch must not wait on itself.
      if (exec.name === toolName) await streaming?.drain?.(exec.agent)
      const step = exec.toolStep ?? exec.toolSet
      const { specs, envelopes } = toolSpecs(visibleSchemas(exec.agent, step))
      const { entry, shell, restarted: wasRestarted } = await kernelFor(exec, specs)
      entry.current.set(shell, exec)
      entry.envelopes.set(shell, envelopes)
      // One controller per cell, mirroring Code Mode's `runController`: sub-calls take THIS signal, so
      // aborting it below is what cancels a call still parked on an approval. `dsh-user-approval`
      // answers an aborted request `cancelled`, so the escalation is refused rather than performed —
      // hours later, inside no turn, with nothing left to record that it happened.
      const cell = new AbortController()
      // Read the live preference once per cell so an active gather keeps a consistent policy.
      if (readToolConcurrency(ctx, config)) cell.scheduler = new SubcallScheduler(subcallPipeline, cell.signal)
      entry.cells.set(shell, cell)
      const onOuterAbort = () => cell.abort(exec.signal.reason)
      exec.signal.addEventListener('abort', onOuterAbort, { once: true })
      try {
        // Only resend the bindings when the visible set actually moved — an unchanged catalogue is the norm, and it is 30+ schemas on the wire.
        const key = specsKey(specs)
        const rebind = key === entry.sent.get(shell) ? undefined : specs
        const source = cellSources.get(exec) ?? (streaming?.isEnabled(exec.agent, step) ? (async function* () { yield args.code })() : undefined)
        const result = source === undefined ? await entry.kernel.exec(args.code, exec.signal, rebind, shell) : await entry.kernel.execStream(source, exec.signal, rebind, shell)
        const observation = renderCell(result)
        // Failure can precede or follow rebinding, so neither the previous nor the requested catalogue is confirmed.
        if (result.ok) entry.sent.set(shell, key)
        else entry.sent.delete(shell)
        const output = wasRestarted
          ? `[the interpreter was restarted; every earlier binding is gone]\n${observation}`
          : observation
        cellResults.set(exec.token ?? exec, { ok: result.ok, content: [{ type: 'text', text: output }] })
        return output
      } catch (error) {
        // A hard interrupt or policy change destroys the namespace; make the lost state explicit so the model can rebuild it.
        if (error?.name !== 'KernelDeadError') throw error
        entry.sent.delete(shell)
        return `[the interpreter is gone; every earlier binding with it. A kernel can be terminated by cancellation or a sandbox policy change. Rebuild what you need.]\n<error>\n${error.message}\n</error>`
      } finally {
        exec.signal.removeEventListener('abort', onOuterAbort)
        // Cancel what this cell left in flight, then let all of it settle BEFORE the slot is released
        // and this tool call returns. Draining here is what keeps every settle event inside the turn
        // its `-start` opened — the only place the v3/v4 reader accepts one — and a call that never got
        // its approval is aborted instead of performing a side effect no log can account for.
        cell.abort('cell settled')
        await drainDispatches(entry, shell)
        entry.cells.delete(shell)
        entry.current.delete(shell)
      }
    },
    // Same shape `run_code` uses. NOTE: it will not render as the syntax- highlighted "Code" card — `dsh-client-ui-tool` keys that variant off a hardcoded `TOOL_VARIANTS` map (`run_code: 'code'`, `lang: 'typescript'`), not off the call view, and `run_code` is a reserved name. A terminal card was worse: it rendered the cell's first line as if it were a shell command. No `presentResult` — the raw result content is what a code card shows, and the tagged sections already read well.
    presentCall: (args) => ({
      card: 'generic',
      title: args.description,
      kind: 'execute',
      rawInput: args.code,
    }),
  })
  ctx.effect(() => ctx.tools.register(pythonTool))
  if (streaming) ctx.effect(() => ctx.tools.register(defineTool({
    name: streaming.streamToolName,
    description: 'Admit one raw Python source stream. This capability authorizes incremental execution, not a completed IPython cell.',
    parameters: { streamId: { type: 'string', required: true }, description: { type: 'string', required: true } },
    output: pythonTool.output,
    projectContent: pythonTool.projectContent,
    async execute(args, exec) {
      const source = streaming.claim(args.streamId, exec.callId, exec.agent)
      // Retain the real execution object: its private identity owns nested tools.
      cellSources.set(exec, source)
      try { return await pythonTool.execute({ code: '', description: args.description }, exec) }
      finally { cellSources.delete(exec) }
    },
  }), { when: () => readStreaming(ctx, config) }))
}

export default { name, inject, apply }
