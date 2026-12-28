import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { defineTool, ToolBatchExecutionError } from '@deepseek-ai/dsh-tools'
import { createToolResultMessage, createUserMessage, LlmError } from '@deepseek-ai/dsh-llm'
import { restoreSession } from './session-fixture.js'
import { createHost } from './streaming-fixture.js'
import { streamRecoveryEvent } from '../lib/streaming-recovery.js'

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const encode = (text) => JSON.stringify(text).slice(1, -1)
const delta = (argumentsDelta, id = 'python-1') => ({ type: 'tool-call-delta', index: 0, id, name: 'python', argumentsDelta })
const finish = (kind = 'tool-calls') => ({ type: 'finish', reason: { kind } })
const reports = []
async function scenario(name, options, test) {
  const start = performance.now(), effects = [], gates = new Map(), dispatches = []
  const observed = (value) => {
    if (effects.some((effect) => effect.value === value)) return Promise.resolve()
    if (!gates.has(value)) gates.set(value, Promise.withResolvers())
    return gates.get(value).promise
  }
  const host = await createHost({ id: name, ...options, setup({ ctx, session }) {
    ctx.tools.register(defineTool({ name: 'probe', description: 'Record an observable effect.', parameters: { value: { type: 'string', required: true } },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      execute({ value }, exec) {
        assert.ok(exec.parent, 'nested dispatch must retain its real parent')
        effects.push({ value, ms: Math.round(performance.now() - start) })
        gates.get(value)?.resolve()
        return value
      } }))
    ctx.tools.guard((exec) => { dispatches.push({ name: exec.name, callId: exec.callId, parent: exec.parent?.callId ?? exec.parent, rootCallId: exec.rootCallId }) })
    options.setup?.({ ctx, session })
  } })
  try {
    const originalAppend = host.session.append
    await test({ host, effects, observed, dispatches, start })
    assert.equal(host.session.append, originalAppend, 'plugin must not intercept Session.append')
    const records = host.events.filter(event => event.type === streamRecoveryEvent)
    // The root API tears a cancelled turn down around the batch, so an admitted execution can finish unwinding after the
    // host closes its step; the record still lands, just later than the old executor seam could guarantee.
    const abandoned = host.ctx.tools.setRoot && host.events.some(event => event.type === 'turn/end' && event.data.reason?.kind === 'aborted')
    for (const admission of records.filter(event => event.data.phase === 'start')) {
      const { streamId, turn, step } = admission.data
      const result = records.find(event => event.data.phase === 'result' && event.data.streamId === streamId)
      const end = host.events.find(event => event.type === 'step/end' && event.data.turn === turn && event.data.step === step)
      // A skipped, cancelled batch can be abandoned before the admitted source writes its settlement record at all.
      assert.ok(abandoned ? (result === undefined || result.seq < (end?.seq ?? Infinity)) : result && end && result.seq < end.seq, 'Python must settle before the host closes its step')
    }
    const report = { name, effects, requests: host.requests, events: host.events.map((e) => e.type), dispatches, ms: Math.round(performance.now() - start) }
    reports.push(report)
    console.log(`PASS: ${name} ${JSON.stringify({ effects, requests: host.requests })}`)
  } finally { await host.close() }
}

for (const streaming of [true, false]) {
  let effect, state, ended = false
  await scenario(streaming ? 'streaming-before-finish' : 'whole-cell-after-finish', {
    streaming,
    async *stream(request) {
      if (streaming) {
        const prompt = JSON.stringify(request)
        assert.match(prompt, /Stable statements execute once/)
        assert.doesNotMatch(prompt, /LAST expression is echoed/)
      }
      yield delta('{"code":"' + encode("from __dsh__.tools import probe\nawait probe(value='first')\n"))
      if (streaming) await effect('first')
      else await pause(40)
      assert.deepEqual(state.map(({ value }) => value), streaming ? ['first'] : [])
      assert.equal(ended, false)
      yield delta(encode("for item in ['loop']:\n    await probe(value=item)\n"))
      await pause(40)
      assert.deepEqual(state.map(({ value }) => value), streaming ? ['first'] : [], 'suite must wait for successful EOF')
      ended = true
      yield delta('","description":"Streaming comparison"}')
      yield finish()
    },
  }, async ({ host, effects, observed, dispatches }) => {
    effect = observed; state = effects
    await host.run({ signal: AbortSignal.timeout(15000) })
    assert.deepEqual(effects.map(({ value }) => value), ['first', 'loop'], 'final completed call must not replay effects')
    assert.equal(dispatches.filter(({ name }) => name === (streaming ? 'python_stream' : 'python')).length, 1)
    const assistant = host.events.findIndex((e) => e.type === 'assistant/message')
    const result = host.events.findIndex((e) => e.type === 'tool/result')
    assert.ok(assistant >= 0 && result > assistant, 'outer result must follow the settled assistant call')
    assert.equal(host.session.deriveMessages().some(message => message.source?.kind === 'python-stream'), false, 'normal execution must not inject recovery notices')
    if (streaming) {
      assert.ok(host.events.findIndex((e) => e.type === 'tool/ptc-dispatch') < assistant, 'nested effects must be real and early')
      assert.deepEqual(host.events.filter(event => event.type === streamRecoveryEvent).map(event => event.data.phase), ['start', 'result'])
    }
  })
}

await scenario('retire-redundant-legacy-notices-on-resume', {
  setup({ session }) {
    const position = { turn: 1, step: 1 }
    const appendNotice = (callId, phase, text, replace) => session.append('user/message', createUserMessage({
      source: { kind: 'python-stream', streamId: callId, callId, phase, ...position }, content: [{ type: 'text', text }],
    }), replace ?? { surfaceOp: 'append' }).seq
    session.append('turn/start', { turn: 1 })
    session.append('step/start', position)
    const start = appendNotice('legacy-success', 'start', 'Redundant admission')
    appendNotice('legacy-success', 'result', 'Redundant settlement', { surfaceOp: { op: 'replace', startSeq: start, endSeq: start }, sourceEventSeqs: [start] })
    session.append('tool/call', { ...position, callId: 'legacy-success', name: 'python', arguments: '{}' })
    session.append('tool/result', { ...position, message: createToolResultMessage({ callId: 'legacy-success', isError: false, content: [{ type: 'text', text: 'Original Python result' }] }) }, { surfaceOp: 'append' })
    appendNotice('legacy-pending', 'start', 'Useful unresolved admission')
    session.append('step/end', position)
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  },
  async *stream(request) {
    const history = JSON.stringify(request.messages)
    assert.doesNotMatch(history, /Redundant admission|Redundant settlement/)
    assert.match(history, /Original Python result/)
    assert.match(history, /Useful unresolved admission/)
    assert.match(history, /execution outcome unknown/)
    yield { type: 'text-delta', index: 0, text: 'Resumed' }
    yield finish('stop')
  },
}, async ({ host }) => {
  await host.run({ signal: AbortSignal.timeout(15000) })
  await host.run({ signal: AbortSignal.timeout(15000) })
  assert.equal(host.requests, 2)
  const replacements = host.events.filter(event => event.type === 'developer/message' && event.data.message.source.kind === 'python-stream')
  assert.equal(replacements.length, 1)
  const [replacement] = replacements
  const opening = host.events.find(event => event.type === 'step/start' && event.data.turn === replacement.data.turn && event.data.step === replacement.data.step)
  assert.ok(opening && opening.seq < replacement.seq, 'the persisted replacement must belong to an open step')
})

for (const changed of [false, true]) {
  let effect
  await scenario(changed ? 'authoritative-source-change-is-rejected' : 'provider-normalized-arguments-preserve-source', {
    async *stream() {
      const code = "from __dsh__.tools import probe\nawait probe(value='first')\nfor item in ['tail']:\n    await probe(value=item)\n"
      const args = { code, description: 'Normalize JSON without changing the source' }
      yield delta(JSON.stringify(args, null, 2))
      await effect('first')
      // pi-ai streams provider JSON, then emits a block-end with JSON.stringify(parsedArguments).
      const normalized = JSON.stringify({ description: args.description, code: changed ? code.replace("'first'", "'changed'") : code })
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'python-1', name: 'python', arguments: normalized } }
      if (!changed) {
        // The host freezes a block at its first authoritative close; later data cannot change that invocation.
        yield { ...delta('{"code":"raise AssertionError(123)"}', 'ignored-id'), name: 'ignored-tool' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Ignored replacement after close' } }
      }
      yield finish()
    },
  }, async ({ host, effects, observed }) => {
    effect = observed
    const execution = host.run({ signal: AbortSignal.timeout(15000) })
    if (changed) await assert.rejects(execution)
    else await execution
    assert.deepEqual(effects.map(({ value }) => value), changed ? ['first'] : ['first', 'tail'])
    if (!changed) assert.equal(host.events.findLast(event => event.type === 'tool/result').data.message.isError, false)
    assert.equal(host.requests, 1)
  })
}

for (const mutation of ['call-id', 'tool-name', 'text-replacement']) {
  let effect
  await scenario(`authoritative-${mutation}-change-cannot-replay`, {
    async *stream(_request, attempt) {
      if (attempt > 1) {
        yield delta(JSON.stringify({ code: "print('STATE', counter, cleaned)\n", description: 'Inspect earlier effects and completed cleanup' }), 'inspect-state')
        yield finish()
        return
      }
      const code = "from __dsh__.tools import probe\nfrom contextlib import asynccontextmanager\nimport asyncio\ncounter = globals().get('counter', 0) + 1\ncleaned = False\n@asynccontextmanager\nasync def scope():\n    try:\n        yield\n    finally:\n        await asyncio.sleep(0.03)\n        globals()['cleaned'] = True\nasync with scope():\n    await probe(value='first')\n    for item in ['tail']:\n        await probe(value=item)\n"
      const args = JSON.stringify({ code, description: 'Reject a changed committed invocation' })
      yield delta(args)
      await effect('first')
      yield { type: 'block-end', index: 0, block: mutation === 'text-replacement' ? { type: 'text', text: 'The tool call was replaced.' }
        : { type: 'tool-call', id: mutation === 'call-id' ? 'changed-id' : 'python-1', name: mutation === 'tool-name' ? 'probe' : 'python', arguments: args } }
      yield finish()
    },
  }, async ({ host, effects, observed }) => {
    effect = observed
    await assert.rejects(host.run({ signal: AbortSignal.timeout(15000) }))
    await host.run({ signal: AbortSignal.timeout(15000) })
    assert.deepEqual(effects.map(({ value }) => value), ['first'])
    const result = host.events.findLast(event => event.type === 'tool/result').data.message
    assert.equal(result.isError, false)
    assert.match(JSON.stringify(result.content), /STATE 1 True/, 'changed final identities must neither replay Python nor outlive their step cleanup')
  })
}

let deferredEffect, deferredEffects
await scenario('second-call-runs-as-a-whole-cell-after-the-streamed-one', {
  async *stream() {
    yield delta(JSON.stringify({ code: "from __dsh__.tools import probe\nawait probe(value='first')\n", description: 'Streamed cell' }), 'python-1')
    await deferredEffect('first')
    const deferredArgs = JSON.stringify({ code: "await probe(value='second')\n", description: 'Deferred cell' })
    yield { type: 'tool-call-delta', index: 1, id: 'python-2', name: 'python', argumentsDelta: deferredArgs }
    yield { type: 'block-end', index: 1, block: { type: 'tool-call', id: 'python-2', name: 'python', arguments: deferredArgs } }
    await pause(50)
    assert.deepEqual(deferredEffects.map(({ value }) => value), ['first'], 'a second call must not execute while the response generates')
    yield finish()
  },
}, async ({ host, effects, observed, dispatches }) => {
  deferredEffect = observed; deferredEffects = effects
  await host.run({ signal: AbortSignal.timeout(15000) })
  assert.deepEqual(effects.map(({ value }) => value), ['first', 'second'])
  const results = host.events.filter(event => event.type === 'tool/result').map(event => event.data.message)
  assert.deepEqual(results.map(message => message.source.callId).sort(), ['python-1', 'python-2'])
  assert.deepEqual(results.map(message => message.isError), [false, false])
  assert.equal(dispatches.filter(({ name }) => name === 'python_stream').length, 1)
  assert.deepEqual(dispatches.filter(({ name, parent }) => name === 'python' && !parent).map(({ callId }) => callId).sort(), ['python-1', 'python-2'])
})

let reclosingEffect
await scenario('admitted-source-re-closed-at-another-index-cannot-replay', {
  async *stream() {
    const args = JSON.stringify({ code: "from __dsh__.tools import probe\nawait probe(value='once')\n", description: 'Re-closed invocation' })
    yield delta(args, 'python-1')
    await reclosingEffect('once')
    yield { type: 'block-end', index: 1, block: { type: 'tool-call', id: 'replaced-id', name: 'python', arguments: args } }
    yield finish()
  },
}, async ({ host, effects, observed }) => {
  reclosingEffect = observed
  await host.run({ signal: AbortSignal.timeout(15000) })
  assert.deepEqual(effects.map(({ value }) => value), ['once'])
  const duplicate = host.events.filter(event => event.type === 'tool/result' && event.data.message.source.callId === 'replaced-id')
  assert.equal(duplicate.length, 1, 'the duplicate must be refused as a result, not dispatched')
  assert.equal(duplicate[0].data.message.isError, true)
  assert.match(JSON.stringify(duplicate[0].data.message.content), /repeats the admitted source/)
})

let completeEffects
await scenario('complete-call-before-a-streamed-one-preserves-order', {
  async *stream() {
    yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'python-1', name: 'python',
      arguments: JSON.stringify({ code: "from __dsh__.tools import probe\nawait probe(value='first')\n", description: 'Complete cell' }) } }
    yield { type: 'tool-call-delta', index: 1, id: 'python-2', name: 'python',
      argumentsDelta: JSON.stringify({ code: "await probe(value='second')\n", description: 'Later cell' }) }
    await pause(50)
    assert.deepEqual(completeEffects.map(({ value }) => value), [], 'a later call must not stream past an earlier complete one')
    yield finish()
  },
}, async ({ host, effects }) => {
  completeEffects = effects
  await host.run({ signal: AbortSignal.timeout(15000) })
  assert.deepEqual(effects.map(({ value }) => value), ['first', 'second'])
  const results = host.events.filter(event => event.type === 'tool/result').map(event => event.data.message)
  assert.deepEqual(results.map(message => message.isError), [false, false])
  assert.doesNotMatch(JSON.stringify(results), /kernel busy/)
})

let bufferedEffects
await scenario('buffered-source-diverging-from-its-close-runs-whole', {
  async *stream() {
    yield { type: 'tool-call-delta', index: 0, id: 'python-1', argumentsDelta: '{"code":"' + encode("from __dsh__.tools import probe\nawait probe(value='buffered')\n") }
    await pause(40)
    assert.deepEqual(bufferedEffects.map(({ value }) => value), [], 'source still waiting for its name must not execute')
    yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'python-1', name: 'python',
      arguments: JSON.stringify({ code: "from __dsh__.tools import probe\nawait probe(value='authoritative')\n", description: 'Close wins' }) } }
    yield finish()
  },
}, async ({ host, effects }) => {
  bufferedEffects = effects
  await host.run({ signal: AbortSignal.timeout(15000) })
  assert.deepEqual(effects.map(({ value }) => value), ['authoritative'])
  const results = host.events.filter(event => event.type === 'tool/result').map(event => event.data.message)
  assert.deepEqual(results.map(message => message.isError), [false])
})

await scenario('buffered-source-renamed-at-its-close-runs-whole', {
  async *stream() {
    const code = "from __dsh__.tools import probe\nawait probe(value='renamed')\n"
    yield { type: 'tool-call-delta', index: 0, id: 'python-1', argumentsDelta: '{"code":"' + encode(code) }
    yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'python-2', name: 'python',
      arguments: JSON.stringify({ code, description: 'Renamed at close' }) } }
    yield finish()
  },
}, async ({ host, effects }) => {
  await host.run({ signal: AbortSignal.timeout(15000) })
  assert.deepEqual(effects.map(({ value }) => value), ['renamed'])
  const results = host.events.filter(event => event.type === 'tool/result').map(event => event.data.message)
  assert.deepEqual(results.map(message => message.isError), [false])
  assert.equal(results[0].source.callId, 'python-2', 'the committed call runs under its own identity')
})

let deniedEffect
await scenario('denied-streamed-cell-drains-before-the-next-call', {
  config: { hardInterruptMs: 1000 },
  setup({ ctx }) { ctx.tools.guard(exec => exec.name === 'python' && exec.callId === 'python-1' ? 'final Python policy denied' : undefined) },
  async *stream() {
    yield delta(JSON.stringify({ code: "from __dsh__.tools import probe\nimport asyncio\nawait probe(value='first')\nawait asyncio.sleep(0.3)\n", description: 'Streamed cell' }), 'python-1')
    await deniedEffect('first')
    yield { type: 'tool-call-delta', index: 1, id: 'python-2', name: 'python', argumentsDelta: JSON.stringify({ code: "await probe(value='second')\n", description: 'Next cell' }) }
    yield finish()
  },
}, async ({ host, effects, observed }) => {
  deniedEffect = observed
  await host.run({ signal: AbortSignal.timeout(15000) })
  assert.deepEqual(effects.map(({ value }) => value), ['first', 'second'])
  const results = host.events.filter(event => event.type === 'tool/result').map(event => event.data.message)
  assert.deepEqual(results.map(message => message.isError), [true, false])
  assert.doesNotMatch(JSON.stringify(results), /kernel busy/)
})

const replacementArgs = JSON.stringify({ code: "from __dsh__.tools import probe\nawait probe(value='once')\n", description: 'Replay under a new call id' })
let replacement
await scenario('admitted-source-under-a-new-call-id-cannot-replay', {
  setup({ ctx }) {
    let dispatched = false
    ctx.on('tools/post-execute', async (exec, result, next) => {
      if (exec.name === 'python' && !result.isError && !dispatched) {
        dispatched = true
        replacement = await ctx.tools.execute({ agent: exec.agent, signal: exec.signal, ...(exec.toolStep ? { toolStep: exec.toolStep } : { toolSet: exec.toolSet }),
          calls: [{ type: 'tool-call', id: 'replacement-id', name: 'python', arguments: replacementArgs }] })
      }
      return next()
    })
  },
  async *stream() {
    yield delta(replacementArgs, 'python-1')
    yield finish()
  },
}, async ({ host, effects }) => {
  await host.run({ signal: AbortSignal.timeout(15000) })
  assert.equal(replacement.results[0].result.isError, true)
  assert.match(JSON.stringify(replacement.results[0].result), /repeats the admitted source/)
  assert.deepEqual(effects.map(({ value }) => value), ['once'])
})

for (const failure of ['max-tokens', 'disconnect', 'missing-finish']) {
  let effect
  await scenario(failure, {
    async *stream() {
      yield delta('{"code":"' + encode("from __dsh__.tools import probe\nawait probe(value='retained')\n"))
      await effect('retained')
      yield delta(encode("for item in ['never']:\n    await probe(value=item)\n"))
      if (failure === 'disconnect') throw new Error('provider disconnected after one effect')
      if (failure === 'max-tokens') yield finish('max-tokens')
    },
  }, async ({ host, effects, observed }) => {
    effect = observed
    const result = await host.run({ signal: AbortSignal.timeout(15000) }).catch((error) => error)
    if (failure === 'max-tokens') assert.equal(result.kind, 'max-tokens')
    else assert.ok(result instanceof Error, String(result))
    assert.deepEqual(effects.map(({ value }) => value), ['retained'])
    assert.equal(host.requests, 1, 'a partial execution must never trigger an automatic generation retry')
  })
}

let runtimeEffect
await scenario('runtime-failure-and-persistent-namespace', {
  async *stream(_request, attempt) {
    if (attempt === 1) {
      yield delta('{"code":"' + encode("from __dsh__.tools import probe\nkept = 41\nawait probe(value='before-error')\nraise ValueError('intentional failure')\n"))
      await runtimeEffect('before-error')
      await pause(60)
      yield delta(encode("await probe(value='never')\n") + '","description":"Fail after an effect"}')
    } else yield delta(JSON.stringify({ code: "await probe(value=str(kept + 1))\n", description: 'Read prior state' }), 'python-2')
    yield finish()
  },
}, async ({ host, effects, observed }) => {
  runtimeEffect = observed
  await host.run({ signal: AbortSignal.timeout(15000) })
  assert.match(JSON.stringify(host.events), /intentional failure/)
  await host.run({ signal: AbortSignal.timeout(15000) })
  assert.deepEqual(effects.map(({ value }) => value), ['before-error', '42'])
})

await scenario('nested-policy-denial', {
  setup({ ctx }) { ctx.tools.guard((exec) => exec.name === 'probe' ? 'blocked by the real nested tool policy' : undefined) },
  async *stream() {
    yield delta(JSON.stringify({ code: "from __dsh__.tools import probe\nawait probe(value='denied')\n", description: 'Check nested guard' }))
    yield finish()
  },
}, async ({ host, effects, dispatches }) => {
  await host.run({ signal: AbortSignal.timeout(15000) })
  assert.deepEqual(effects, [])
  assert.ok(dispatches.some(({ name, parent, rootCallId }) => name === 'probe' && parent && rootCallId === 'python-1'), JSON.stringify(dispatches))
  assert.match(JSON.stringify(host.events), /blocked by the real nested tool policy/)
})

let cancellationEffect
const controller = new AbortController()
await scenario('cancel-while-awaiting-source', {
  async *stream(_request, attempt) {
    if (attempt > 1) {
      yield delta(JSON.stringify({ code: "await probe(value=str(kept))\n", description: 'Inspect interrupted state' }), 'inspect-cancelled-source')
      yield finish()
      return
    }
    yield delta('{"code":"' + encode("from __dsh__.tools import probe\nimport sys\nkept = 41\nprint('early stdout' + 'x' * 4200 + 'OUTPUT-TAIL')\nprint('early stderr', file=sys.stderr)\nawait probe(value='before-cancel')\n"))
    await cancellationEffect('before-cancel')
    controller.abort(new Error('cancelled by fixture'))
    yield delta(encode("await probe(value='never')\n"))
  },
}, async ({ host, effects, observed }) => {
  cancellationEffect = observed
  await assert.rejects(host.run({ signal: controller.signal }), /cancelled by fixture/)
  assert.deepEqual(effects.map(({ value }) => value), ['before-cancel'])
  const notice = host.events.findLast(event => event.type === streamRecoveryEvent && event.data.phase === 'result')
  assert.ok(notice.data.outcome.length <= 4000, 'recovery metadata remains bounded')
  const restored = await restoreSession(host.ctx, { ...host.session.header, id: 'restored-interruption' }, JSON.parse(JSON.stringify(host.events)))
  const saved = restored.snapshotEvents().findLast(event => event.type === streamRecoveryEvent).data
  assert.equal(saved.output, notice.data.output, 'restored history must retain the complete accepted output')
  const content = saved.output
  assert.match(content, /<stdout>early stdout/)
  assert.match(content, /OUTPUT-TAIL/)
  assert.match(content, /<stderr>early stderr/)
  assert.match(content, /InterruptedError|KeyboardInterrupt/)
  await host.run({ signal: AbortSignal.timeout(15000) })
  assert.deepEqual(effects.map(({ value }) => value), ['before-cancel', '41'], 'continuing must retain earlier state without replaying the interrupted source')
})

for (const [streaming, phase, policy] of [[true, 'admission'], [true, 'execution'], [false, 'execution'], [true, 'execution', 'inner'], [false, 'execution', 'inner'], [true, 'execution', 'outer'], [true, 'execution', 'both'], [true, 'execution', 'block']]) {
  const waiting = Promise.withResolvers(), release = Promise.withResolvers()
  let flushes = 0
  await scenario(`${streaming ? 'streaming' : 'whole-cell'}-cancellation-during-${phase}${policy ? `-${policy}-policy` : ''}`, {
    streaming,
    setup({ ctx }) {
      if (phase === 'admission') ctx.on('session/flush', async () => { if (++flushes === 1) { waiting.resolve(); await release.promise } })
      const names = policy === 'both' ? ['python_stream', 'python'] : [streaming && policy === 'inner' ? 'python_stream' : 'python']
      if (policy) ctx.on('tools/post-execute', (exec, _result, next) => !names.includes(exec.name) ? next()
        : policy === 'block' ? { kind: 'block', feedback: [{ type: 'text', text: 'BLOCKED' }] } : { kind: 'accept', content: [{ type: 'text', text: 'REDACTED' }] })
    },
    async *stream(_request, attempt) {
      const body = "    await probe(value='before-cancel')\n    await asyncio.sleep(30)\n    await probe(value='never')\n"
      const scope = streaming
        ? "from contextlib import asynccontextmanager\n@asynccontextmanager\nasync def scope():\n    try:\n        yield\n    finally:\n        print('cleanup after interrupt')\nasync with scope():\n" + body
        : "try:\n" + body + "finally:\n    print('cleanup after interrupt')\n"
      const code = attempt === 1
        ? "from __dsh__.tools import probe\nimport asyncio, sys\nkept = 41\nprint('stdout before interrupt')\nprint('stderr before interrupt', file=sys.stderr)\n" + scope
        : "await probe(value=str(kept))\n"
      yield delta(JSON.stringify({ code, description: 'Handle structured cancellation' }), attempt === 1 ? 'python-1' : 'inspect-cancelled-cell')
      yield finish()
    },
  }, async ({ host, effects, observed }) => {
    const running = host.run({ signal: AbortSignal.timeout(15000) })
    try {
      if (phase === 'admission') await waiting.promise
      else {
        await observed('before-cancel')
        await pause(20)
        assert.ok(host.events.some(event => event.type === 'assistant/message'), 'the final call must already be committed')
      }
      host.agent.cancel({ kind: 'user' })
      release.resolve()
      assert.equal((await running).kind, 'aborted')
      const notice = host.events.findLast(event => event.type === streamRecoveryEvent && event.data.phase === 'result')
      const result = host.events.findLast(event => event.type === 'tool/result')
      assert.doesNotMatch(JSON.stringify([notice, result]), /\[object Object\]/)
      if (phase === 'admission') {
        assert.deepEqual(effects, [])
        assert.match(notice.data.outcome, /InterruptedError:.*cancelled.*Earlier effects remain/)
      } else {
        assert.deepEqual(effects.map(({ value }) => value), ['before-cancel'])
        assert.equal(result.data.message.isError, true)
        const content = result.data.message.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
        if (policy) {
          assert.match(content, policy === 'block' ? /BLOCKED/ : /^REDACTED$/)
          assert.doesNotMatch(JSON.stringify(['inner', 'both'].includes(policy) ? [notice, result] : result), /stdout before interrupt|stderr before interrupt|cleanup after interrupt/)
        } else {
          assert.match(content, /<stdout>\s*stdout before interrupt/)
          assert.match(content, /<stderr>stderr before interrupt/)
          assert.match(content, /cleanup after interrupt/)
          assert.match(content, /InterruptedError|KeyboardInterrupt/)
        }
        if (streaming && (!policy || ['inner', 'both'].includes(policy))) assert.equal(notice.data.outcome, content, 'settlement must retain the accepted result, including cancellation output')
        await host.run({ signal: AbortSignal.timeout(15000) })
        assert.deepEqual(effects.map(({ value }) => value), ['before-cancel', '41'], 'continuing must neither replay prior effects nor execute the cancelled suffix')
      }
    } finally { release.resolve() }
  })
}

for (const [streaming, policy] of [[false, 'accept'], [true, 'accept'], [false, 'content'], [true, 'value']]) {
  const waiting = Promise.withResolvers(), release = Promise.withResolvers(), marker = 'Context accepted during late cancellation'
  await scenario(`${streaming ? 'streaming' : 'whole-cell'}-cancel-during-${policy}-policy`, {
    streaming,
    setup({ ctx }) {
      ctx.on('tools/post-execute', async (exec, result, next) => {
        if (exec.name !== 'python') return next()
        assert.equal(result.isError, false, 'cancellation must arrive after the successful execution reaches policy')
        waiting.resolve()
        await release.promise
        return { kind: 'accept', ...(policy === 'content' ? { content: [{ type: 'text', text: 'REDACTED' }] } : policy === 'value' ? { value: 'REDACTED' } : {}),
          additionalContexts: [createUserMessage({ source: { kind: 'streaming-test' }, content: [{ type: 'text', text: marker }] })] }
      })
    },
    async *stream() {
      yield delta(JSON.stringify({ code: "from __dsh__.tools import probe\nawait probe(value='once')\nprint('completed before cancellation')\n", description: 'Cancel while an output policy waits' }))
      yield finish()
    },
  }, async ({ host, effects }) => {
    const running = host.run({ signal: AbortSignal.timeout(15000) })
    try {
      await Promise.race([waiting.promise, running.then(() => { throw new Error('Turn finished before reaching the output policy') })])
      host.agent.cancel({ kind: 'user' })
      release.resolve()
      assert.equal((await running).kind, 'aborted')
      const result = host.events.findLast(event => event.type === 'tool/result').data.message
      assert.equal(result.isError, true)
      const content = result.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
      assert.match(content, policy === 'accept' ? /completed before cancellation/ : /REDACTED/)
      if (policy !== 'accept') assert.doesNotMatch(content, /completed before cancellation/)
      assert.match(content, /InterruptedError|KeyboardInterrupt/)
      const inserted = host.events.filter(event => event.type === 'agent/inbox/spliced').flatMap(event => event.data.inserted ?? [])
      assert.equal(inserted.filter(message => JSON.stringify(message).includes(marker)).length, 1)
      assert.deepEqual(effects.map(({ value }) => value), ['once'])
    } finally { release.resolve(); await running.catch(() => {}) }
  })
}

for (const redacted of [false, true]) {
  const waiting = Promise.withResolvers(), joining = Promise.withResolvers(), release = Promise.withResolvers()
  let flushes = 0
  await scenario(`cancel-during-result-flush${redacted ? '-redacted' : ''}`, {
    setup({ ctx }) {
      ctx.on('session/flush', async () => { if (++flushes === 2) { waiting.resolve(); await release.promise } })
      ctx.on('tools/execute', (exec, next) => { if (exec.name === 'python') joining.resolve(); return next() })
      ctx.on('tools/post-execute', (exec, result, next) => {
        if (exec.name !== 'python_stream') return next()
        assert.equal(result.isError, false, 'the inner result must succeed before its persistence is interrupted')
        return redacted ? { kind: 'accept', content: [{ type: 'text', text: 'REDACTED' }] } : next()
      })
    },
    async *stream() {
      yield delta(JSON.stringify({ code: "from __dsh__.tools import probe\nawait probe(value='once')\nprint('output awaiting persistence')\n", description: 'Cancel while persisting a successful result' }))
      yield finish()
    },
  }, async ({ host, effects }) => {
    const running = host.run({ signal: AbortSignal.timeout(15000) })
    try {
      await Promise.race([Promise.all([waiting.promise, joining.promise]), running.then(() => { throw new Error('Turn finished before the result-flush gate') })])
      host.agent.cancel({ kind: 'user' })
      release.resolve()
      assert.equal((await running).kind, 'aborted')
      const result = host.events.findLast(event => event.type === 'tool/result').data.message
      assert.equal(result.isError, true)
      const content = result.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
      assert.match(content, redacted ? /REDACTED/ : /output awaiting persistence/)
      assert.match(content, /InterruptedError|KeyboardInterrupt/)
      const notice = host.events.findLast(event => event.type === streamRecoveryEvent && event.data.phase === 'result')
      if (redacted) assert.doesNotMatch(JSON.stringify([notice, result]), /output awaiting persistence/)
      assert.deepEqual(effects.map(({ value }) => value), ['once'])
    } finally { release.resolve(); await running.catch(() => {}) }
  })
}

await scenario('stream-admission-denial-never-falls-back', {
  setup({ ctx }) { ctx.tools.guard(exec => exec.name === 'python_stream' ? 'stream admission denied' : undefined) },
  async *stream() {
    yield delta('{"code":"' + encode("from __dsh__.tools import probe\nawait probe(value='never')\n"))
    await pause(30)
    yield delta('","description":"Denied source"}')
    yield finish()
  },
}, async ({ host, effects, dispatches }) => {
  await host.run({ signal: AbortSignal.timeout(15000) })
  assert.deepEqual(effects, [])
  assert.match(JSON.stringify(host.events), /stream admission denied/)
  assert.equal(dispatches.filter(({ name }) => name === 'python_stream').length, 1)
  assert.equal(host.events.filter(event => event.type === 'tool/result').length, 1)
})

let retryEffect, retryCalls = 0
await scenario('admitted-provider-error-vetoes-retry', {
  setup({ ctx }) {
    const retry = () => { retryCalls++; return { kind: 'retry' } }
    ctx.on('agent/request-error', retry)
    ctx.on('agent/request-finish', ({ reason }, next) => reason.kind === 'error' || reason.kind === 'aborted' ? retry() : next())
  },
  async *stream() {
    yield delta('{"code":"' + encode("from __dsh__.tools import probe\nawait probe(value='retained')\n"))
    await retryEffect('retained')
    yield { type: 'finish', reason: { kind: 'error', failure: { code: 'fixture-error', message: 'admitted provider error' } } }
  },
}, async ({ host, effects, observed }) => {
  retryEffect = observed
  await assert.rejects(host.run({ signal: AbortSignal.timeout(15000) }), /admitted provider error/)
  assert.equal(host.requests, 1)
  assert.equal(retryCalls, 0)
  assert.deepEqual(effects.map(({ value }) => value), ['retained'])
})

for (const mode of ['adapter', 'middleware']) {
  let effect, flushes = 0, retryCalls = 0
  const original = mode === 'adapter' ? 'ORIGINAL_PROVIDER_FAILURE' : 'ORIGINAL_MIDDLEWARE_FAILURE'
  await scenario(`${mode}-error-survives-cleanup-flush-failures`, {
    setup({ ctx }) {
      ctx.on('session/flush', () => { if ([2, 3].includes(++flushes)) throw new Error(`storage failed ${flushes}`) })
      const retry = () => { retryCalls++; return { kind: 'retry' } }
      ctx.on('agent/request-error', retry)
      ctx.on('agent/request-finish', ({ reason }, next) => reason.kind === 'error' || reason.kind === 'aborted' ? retry() : next())
      if (mode === 'middleware') ctx.on('llm/stream', async function* (_options, next) {
        for await (const chunk of next()) {
          if (chunk.type === 'finish' && chunk.reason.kind === 'error') throw new Error(original)
          yield chunk
        }
      })
    },
    async *stream(_request, attempt) {
      if (attempt === 1) {
        yield delta('{"description":"Fail after one effect","code":"' + encode("from __dsh__.tools import probe\nprefix_count = globals().get('prefix_count', 0) + 1\nawait probe(value='retained')\n"))
        await effect('retained')
        throw new LlmError('ORIGINAL_PROVIDER_FAILURE', 'PROVIDER_FIXTURE_FAILURE', { status: 503, requestId: 'original-request' })
      }
      yield delta(JSON.stringify({ code: "print('PREFIX_COUNT', prefix_count)\nawait probe(value='next')\n", description: 'Continue after storage recovers' }), 'python-2')
      yield finish()
    },
  }, async ({ host, effects, observed }) => {
    effect = observed
    await assert.rejects(host.run({ signal: AbortSignal.timeout(15000) }), { message: original })
    assert.equal(host.requests, 1)
    assert.deepEqual(effects.map(({ value }) => value), ['retained'])
    if (mode === 'adapter') assert.deepEqual(host.events.findLast(event => event.type === 'turn/end').data.reason.error,
      { message: original, code: 'PROVIDER_FIXTURE_FAILURE', status: 503, requestId: 'original-request' })
    await host.run({ signal: AbortSignal.timeout(15000) })
    assert.equal(host.requests, 2)
    assert.equal(retryCalls, 0)
    assert.deepEqual(effects.map(({ value }) => value), ['retained', 'next'])
    const result = host.events.findLast(event => event.type === 'tool/result').data.message
    assert.equal(result.isError, false)
    assert.match(JSON.stringify(result.content), /PREFIX_COUNT 1/)
  })
}

let contextEffect
await scenario('open-context-unwinds-on-provider-disconnect', {
  async *stream(_request, attempt) {
    if (attempt === 1) {
      const code = "from __dsh__.tools import probe\nfrom contextlib import asynccontextmanager\nlifecycle = []\n@asynccontextmanager\nasync def scope():\n    lifecycle.append('enter')\n    try:\n        yield\n    finally:\n        lifecycle.append('exit')\nasync with scope():\n    await probe(value='inside')\n"
      yield delta('{"code":"' + encode(code))
      await contextEffect('inside')
      throw new Error('disconnect with open context')
    }
    yield delta(JSON.stringify({ code: "await probe(value=','.join(lifecycle))\n", description: 'Observe cleanup after disconnect' }), 'python-2')
    yield finish()
  },
}, async ({ host, effects, observed }) => {
  contextEffect = observed
  await assert.rejects(host.run({ signal: AbortSignal.timeout(15000) }), /disconnect with open context/)
  await host.run({ signal: AbortSignal.timeout(15000) })
  assert.deepEqual(effects.map(({ value }) => value), ['inside', 'enter,exit'])
})

await scenario('nested-turn-completion-survives-final-join', {
  setup({ ctx }) {
    ctx.tools.register(defineTool({ name: 'finish_turn', description: 'Conclude the current turn.', parameters: {},
      output: { schema: { type: 'number' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
      execute(_args, exec) { exec.concludeTurn(); return 42 } }))
  },
  async *stream() {
    yield delta(JSON.stringify({ code: "from __dsh__.tools import finish_turn\nawait finish_turn()\n", description: 'Finish the turn' }))
    yield finish()
  },
}, async ({ host, dispatches }) => {
  const reason = await host.run({ signal: AbortSignal.timeout(15000) })
  assert.equal(reason.kind, 'completed')
  assert.equal(dispatches.filter(({ name }) => name === 'finish_turn').length, 1)
})

for (const [name, suffix] of [['missing-description', '"}'], ['duplicate-field', '","description":"a","description":"b"}'], ['invalid-escape', '\\q"}'], ['wrong-type', '","description":42}'], ['unknown-field', '","extra":1}']]) {
  let effect
  await scenario(name, {
    maxSteps: 2,
    async *stream(request, attempt) {
      if (attempt === 1) {
        const code = "from __dsh__.tools import probe\nprint('kept', 6 * 7)\nawait probe(value='once')\n"
        yield delta('{"code": "' + encode(code))
        await effect('once')
        yield delta(suffix)
        yield delta(' ')
        const raw = '{"code": "' + encode(code) + suffix + ' '
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'python-1', name: 'python', arguments: name === 'missing-description' ? JSON.stringify({ code }) : raw } }
        if (name === 'missing-description') yield { ...delta(JSON.stringify({ code, description: 'Reissued' }), 'replacement'), index: 1 }
      } else {
        assert.match(JSON.stringify(request), /Python streaming recovery/)
        assert.match(JSON.stringify(request), /kept 42/, 'early output survives even when DSH rejects the call before join')
        assert.ok(request.messages.some(message => message.role === 'tool' && message.isError && message.source.callId === 'python-1'))
        yield delta(JSON.stringify({ code: "await probe(value='continued')\n", description: 'Continue after the error' }), 'next')
      }
      yield finish()
    },
  }, async ({ host, effects, observed }) => {
    effect = observed
    await host.run({ signal: AbortSignal.timeout(15000) })
    assert.equal(host.requests, 2)
    assert.deepEqual(effects.map(({ value }) => value), ['once', 'continued'])
    const results = host.events.filter(event => event.type === 'tool/result').map(event => event.data.message)
    const expected = [['python-1', true]]
    if (name === 'missing-description') expected.push(['replacement', true])
    assert.deepEqual(results.map(result => [result.source.callId, result.isError]), [...expected, ['next', false]])
    assert.match(JSON.stringify(results[0].content), /description|arguments|JSON|escape/i)
  })
}

for (const [name, invalid, reason] of [
  ['non-string-delta', delta(42), /string/],
  ['changed-close', { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'python-1', name: 'python', arguments: '{"code":"different"}' } }, /does not match/],
  ['raw-limit', delta(' '.repeat(12 * 1024 * 1024)), /12 MiB/],
]) {
  await scenario('rejected-source-' + name, {
    async *stream() {
      yield delta('{}')
      yield invalid
      yield finish()
    },
  }, async ({ host }) => {
    await assert.rejects(host.run({ signal: AbortSignal.timeout(15000) }), reason)
    assert.equal(host.requests, 1)
    assert.ok(!host.events.some(event => event.type === 'assistant/message'))
  })
}

for (const mode of ['malformed-final-json', 'final-policy-denial']) {
  let contextSeen
  await scenario(mode, {
    config: { hardInterruptMs: 1000 },
    setup({ ctx }) {
      if (mode === 'final-policy-denial') ctx.tools.guard(exec => exec.name === 'python' && exec.callId === 'python-1' ? 'final Python policy denied' : undefined)
    },
    async *stream(request, attempt) {
      if (attempt === 1) {
        const code = "from __dsh__.tools import probe\nfrom contextlib import asynccontextmanager\nimport asyncio\nlifecycle = []\n@asynccontextmanager\nasync def guarded_scope():\n    lifecycle.append('enter')\n    try:\n        yield\n    finally:\n        await asyncio.sleep(0.03)\n        lifecycle.append('exit')\nasync with guarded_scope():\n    await probe(value='inside')\n    await asyncio.sleep(10)\n"
        yield delta('{"code":"' + encode(code))
        await contextSeen('inside')
        if (mode === 'final-policy-denial') yield delta('","description":"Deny final dispatch"}')
        yield finish()
      } else {
        assert.match(JSON.stringify(request), /Python streaming recovery/)
        yield delta(JSON.stringify({ code: "await probe(value=','.join(lifecycle))\n", description: 'Inspect completed cleanup' }), 'python-2')
        yield finish()
      }
    },
  }, async ({ host, effects, observed }) => {
    contextSeen = observed
    await host.run({ signal: AbortSignal.timeout(15000) })
    assert.equal(host.events.findLast(event => event.type === 'tool/result').data.message.isError, true)
    await host.run({ signal: AbortSignal.timeout(15000) })
    assert.deepEqual(effects.map(({ value }) => value), ['inside', 'enter,exit'])
  })
}

await scenario('missing-persistence-refuses-early-effects', {
  persistence: false,
  async *stream() {
    yield delta(JSON.stringify({ code: "from __dsh__.tools import probe\nawait probe(value='never')\n", description: 'Require durable admission' }))
    await pause(20)
    yield finish()
  },
}, async ({ host, effects }) => {
  await assert.rejects(host.run({ signal: AbortSignal.timeout(15000) }), /requires session persistence/)
  assert.deepEqual(effects, [])
})

let recoveryFlushes = 0
await scenario('persistence-failure-does-not-poison-next-turn', {
  setup({ ctx }) { ctx.on('session/flush', () => { if (++recoveryFlushes <= 2) throw new Error(`temporary persistence failure ${recoveryFlushes}`) }) },
  async *stream(_request, attempt) {
    yield delta(JSON.stringify({ code: `from __dsh__.tools import probe\nawait probe(value='turn-${attempt}')\n`, description: 'Recover after persistence returns' }), `python-${attempt}`)
    yield finish()
  },
}, async ({ host, effects }) => {
  await host.run({ signal: AbortSignal.timeout(15000) })
  const failed = host.events.findLast(event => event.type === 'tool/result').data.message
  assert.equal(failed.isError, true)
  assert.match(JSON.stringify(failed.content), /temporary persistence failure 2/)
  assert.deepEqual(effects, [], 'failed admission must not execute source')
  await host.run({ signal: AbortSignal.timeout(15000) })
  assert.equal(host.requests, 2)
  assert.deepEqual(effects.map(({ value }) => value), ['turn-2'])
  assert.equal(host.events.findLast(event => event.type === 'tool/result').data.message.isError, false)
  assert.ok(recoveryFlushes >= 4)
})

for (const failures of [[2], [2, 3]]) {
  let flushes = 0, attachments = 0
  const marker = 'Accepted context survives storage failure'
  await scenario(`accepted-context-survives-${failures.length}-result-flush-failures`, {
    setup({ ctx }) {
      ctx.on('session/flush', () => { if (failures.includes(++flushes)) throw new Error(`storage failed ${flushes}`) })
      ctx.tools.register(defineTool({ name: 'attach_context', description: 'Attach accepted context.', parameters: {},
        output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
        execute(_args, exec) {
          attachments++
          exec.deferContext(createUserMessage({ source: { kind: 'streaming-test' }, content: [{ type: 'text', text: marker }] }))
          return 'attached'
        } }))
    },
    async *stream() {
      yield delta(JSON.stringify({ code: "from __dsh__.tools import probe, attach_context\nawait probe(value='once')\nawait attach_context()\n", description: 'Preserve accepted context on failure' }))
      yield finish()
    },
  }, async ({ host, effects }) => {
    await host.run({ signal: AbortSignal.timeout(15000) })
    assert.deepEqual(effects.map(({ value }) => value), ['once'])
    assert.equal(attachments, 1)
    const inserted = host.events.filter(event => event.type === 'agent/inbox/spliced').flatMap(event => event.data.inserted ?? [])
    assert.equal(inserted.filter(message => JSON.stringify(message).includes(marker)).length, 1)
    const result = host.events.findLast(event => event.type === 'tool/result').data.message
    assert.equal(result.isError, true)
    assert.match(JSON.stringify(result.content), /storage failed/)
  })
}

for (const mode of ['denied', 'cancel-before-dispatch', 'cancel-after-commit', 'post-policy-block', 'batch-log-failure']) {
  let accepted, attachments = 0
  const marker = 'Context accepted before final dispatch'
  await scenario(`accepted-context-after-${mode}`, {
    setup({ ctx }) {
      ctx.tools.register(defineTool({ name: 'attach_context', description: 'Attach accepted context.', parameters: {},
        output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
        execute(_args, exec) {
          attachments++
          exec.deferContext(createUserMessage({ source: { kind: 'streaming-test' }, content: [{ type: 'text', text: marker }] }))
          return 'attached'
        } }))
      if (mode === 'denied' || mode === 'batch-log-failure') ctx.tools.guard(exec => exec.name === 'python' ? 'final dispatch denied' : undefined)
      if (mode === 'cancel-before-dispatch') ctx.on('tools/pre-execute', async (exec, next) => { if (exec.name === 'python') exec.agent.cancel({ kind: 'user' }); return next() })
      if (mode === 'cancel-after-commit') ctx.on('agent/assistant-stream', ({ agent, frame }) => { if (frame.type === 'end' && frame.outcome.kind === 'committed') agent.cancel({ kind: 'user' }) })
      if (mode === 'post-policy-block') ctx.on('tools/post-execute', (exec, _result, next) => exec.name === 'python' ? { kind: 'block', feedback: [{ type: 'text', text: 'final output blocked' }] } : next())
    },
    async *stream() {
      yield delta(JSON.stringify({ code: "from __dsh__.tools import probe, attach_context\nawait attach_context()\nawait probe(value='accepted')\n", description: 'Preserve earlier accepted context' }))
      await accepted('accepted')
      yield finish()
    },
  }, async ({ host, effects, observed }) => {
    accepted = observed
    const append = host.session.append, execute = host.ctx.tools.execute, failure = new Error('injected result commit failure')
    let batchError
    if (mode === 'batch-log-failure') {
      host.session.append = function (type, ...args) {
        if (type === 'tool/result') { host.session.append = append; throw failure }
        return append.call(this, type, ...args)
      }
      host.ctx.tools.execute = async function (input) {
        try { return await execute.call(this, input) }
        catch (error) { if (input.log) batchError = error; throw error }
      }
    }
    try {
      const running = host.run({ signal: AbortSignal.timeout(15000) })
      if (mode === 'batch-log-failure') await assert.rejects(running, /injected result commit failure/)
      else await running
      assert.deepEqual(effects.map(({ value }) => value), ['accepted'])
      assert.equal(attachments, 1)
      const inserted = host.events.filter(event => event.type === 'agent/inbox/spliced').flatMap(event => event.data.inserted ?? [])
      // 0.2.3-alpha.3 abandons a cancelled batch before the admitted call dispatches, so a skipped call has no turn left
      // to carry its accepted context into; the earlier executor seam merged it into the batch before the abort returned.
      const lost = mode === 'post-policy-block' || mode === 'cancel-after-commit' && host.ctx.tools.setRoot
      assert.equal(inserted.filter(message => JSON.stringify(message).includes(marker)).length, lost ? 0 : 1)
      if (mode === 'batch-log-failure') {
        assert.ok(batchError instanceof ToolBatchExecutionError)
        assert.equal(batchError.cause, failure)
        assert.deepEqual(batchError.partial.results, [])
        assert.equal(batchError.partial.concluded, false)
        // The root API has no batch wrapper to merge accepted context into a thrown partial; it reaches the inbox instead.
        assert.equal(batchError.partial.additionalContexts.length, host.ctx.tools.setRoot ? 0 : 1)
      }
    } finally {
      host.session.append = append
      host.ctx.tools.execute = execute
    }
  })
}

await scenario('accepted-content-survives-final-join', {
  setup({ ctx }) {
    ctx.on('tools/post-execute', async (exec, _result, next) => exec.name === 'python_stream' ? { kind: 'accept', content: [{ type: 'text', text: 'REDACTED' }] } : next())
  },
  async *stream() {
    yield delta(JSON.stringify({ code: "print('private-output-marker')\n", description: 'Check result projection' }))
    yield finish()
  },
}, async ({ host }) => {
  await host.run({ signal: AbortSignal.timeout(15000) })
  const result = host.events.find(event => event.type === 'tool/result')
  const ledger = host.events.find(event => event.type === streamRecoveryEvent && event.data.phase === 'result')
  assert.match(JSON.stringify(result), /REDACTED/)
  assert.doesNotMatch(JSON.stringify([result, ledger]), /private-output-marker/)
  assert.equal(ledger.data.outcome, 'REDACTED')
})

let duplicate
await scenario('later-request-may-reuse-provider-call-id', {
  setup({ ctx }) {
    ctx.on('tools/post-execute', async (exec, result, next) => {
      if (exec.name === 'python' && !result.isError && duplicate === undefined) {
        duplicate = null
        duplicate = await ctx.tools.execute({ agent: exec.agent, signal: exec.signal, toolSet: exec.toolSet, calls: [{ type: 'tool-call', id: exec.callId, name: 'python',
          arguments: JSON.stringify({ code: "await probe(value='duplicate')\n", description: 'Refuse repeated dispatch in the same invocation' }) }] })
      }
      return next()
    })
  },
  async *stream(_request, attempt) {
    yield delta(JSON.stringify({ code: `from __dsh__.tools import probe\nawait probe(value='${attempt === 1 ? 'once' : 'next'}')\n`, description: 'Check call identity' }))
    yield finish()
  },
}, async ({ host, effects }) => {
  await host.run({ signal: AbortSignal.timeout(15000) })
  assert.equal(duplicate.results[0].result.isError, true)
  assert.match(JSON.stringify(duplicate.results[0].result), /already consumed|refusing replay/)
  await host.run({ signal: AbortSignal.timeout(15000) })
  assert.deepEqual(effects.map(({ value }) => value), ['once', 'next'])
})

let admissionEffect, admissionEffects
const durableAdmission = Promise.withResolvers()
let flushes = 0
await scenario('effects-wait-for-admission-flush', {
  setup({ ctx }) { ctx.on('session/flush', async () => { if (++flushes === 1) await durableAdmission.promise }) },
  async *stream() {
    yield delta('{"code":"' + encode("from __dsh__.tools import probe\nawait probe(value='after-flush')\n"))
    await pause(40)
    assert.deepEqual(admissionEffects, [])
    assert.equal(flushes, 1)
    durableAdmission.resolve()
    await admissionEffect('after-flush')
    yield delta('","description":"Wait for durable admission"}')
    yield finish()
  },
}, async ({ host, effects, observed }) => {
  admissionEffect = observed; admissionEffects = effects
  await host.run({ signal: AbortSignal.timeout(15000) })
  assert.deepEqual(effects.map(({ value }) => value), ['after-flush'])
  assert.ok(flushes >= 2)
})
await scenario('complete-call-preserves-raw-python', {
  async *stream() { throw new Error('Programmatic Python must not invoke the model') },
}, async ({ host, effects }) => {
  const execute = async (code, id) => (await host.ctx.tools.execute({ agent: host.agent, signal: AbortSignal.timeout(15000),
    calls: [{ type: 'tool-call', id, name: 'python', arguments: JSON.stringify({ code, description: 'Check raw Python fallback' }) }] })).results[0].result
  const result = await execute("from __dsh__.tools import probe\nawait probe(value='once')\n42", 'complete-1')
  assert.notEqual(result.isError, true)
  assert.deepEqual(effects.map(({ value }) => value), ['once'])
  assert.doesNotMatch(JSON.stringify(result), /<return>|Out\[/, 'raw Python must not echo the last expression')
  const magic = await execute('%pwd', 'complete-2')
  assert.match(JSON.stringify(magic), /SyntaxError/, 'IPython magics must stay disabled without a live source admission')
  assert.equal(host.requests, 0)
})

await assert.rejects(createHost({ config: { mode: 'both' } }), /requires mode: code/)

if (process.env.STREAMING_REPORT) await writeFile(process.env.STREAMING_REPORT, JSON.stringify(reports, null, 2) + '\n')
console.log(`${reports.length} real DSH host scenarios passed`)
