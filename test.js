'use strict'

// Two things are being checked.
//
// The contract: the MCP SDK expects `getValidator(schema)` to return a
// function giving `{valid:true,data,errorMessage:undefined}` or
// `{valid:false,data:undefined,errorMessage:string}`, callable many times.
//
// The behaviour: this has to be a drop-in for the providers the SDK already
// ships, so its verdicts are compared against both of them over a corpus of
// tool input schemas. A provider that quietly accepts a tool call the others
// reject would be worse than no provider at all.

const assert = require('node:assert')
const { spawnSync } = require('node:child_process')
const { AtaJsonSchemaValidator, AtaAotJsonSchemaValidator } = require('./index.js')
const { compileTools, schemaKey } = require('./build.js')
const os = require('node:os')
const path = require('node:path')
const fs = require('node:fs')

// The SDK's two providers, reproduced from its source so the comparison does
// not need the SDK installed.
function cfworkerProvider () {
  const { Validator } = require('@cfworker/json-schema')
  return {
    getValidator (schema) {
      const v = new Validator(schema, '2020-12', true)
      return (input) => {
        const r = v.validate(input)
        return r.valid
          ? { valid: true, data: input, errorMessage: undefined }
          : { valid: false, data: undefined, errorMessage: r.errors.map((e) => `${e.instanceLocation}: ${e.error}`).join('; ') }
      }
    },
  }
}

function ajvProvider () {
  const Ajv = require('ajv')
  const ajv = new Ajv()
  return {
    getValidator (schema) {
      const fn = ajv.compile(schema)
      return (input) => (fn(input)
        ? { valid: true, data: input, errorMessage: undefined }
        : { valid: false, data: undefined, errorMessage: ajv.errorsText(fn.errors) })
    },
  }
}

// Tool input schemas of the shape MCP servers actually declare.
const SCHEMAS = [
  { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false },
  { type: 'object', properties: { query: { type: 'string', minLength: 1 }, limit: { type: 'integer', minimum: 1, maximum: 100 } }, required: ['query'] },
  { type: 'object', properties: { mode: { enum: ['read', 'write', 'append'] } }, required: ['mode'] },
  { type: 'object', properties: { files: { type: 'array', items: { type: 'string' }, minItems: 1 } }, required: ['files'] },
  { type: 'object', properties: { config: { type: 'object', properties: { retries: { type: 'integer', minimum: 0 } }, required: ['retries'] } } },
  { type: 'object', properties: { when: { type: 'string', format: 'date-time' } } },
  { type: 'object', properties: { id: { type: ['string', 'null'] } } },
  { type: 'object', properties: { a: { type: 'number', multipleOf: 0.5 } } },
  { type: 'object', properties: { tags: { type: 'array', items: { type: 'string' }, uniqueItems: true } } },
  { type: 'object', properties: { choice: { anyOf: [{ type: 'string' }, { type: 'number' }] } } },
]

const ARGS = [
  {}, { path: 'a/b.txt' }, { path: 42 }, { path: 'x', extra: 1 },
  { query: '', limit: 5 }, { query: 'hi', limit: 0 }, { query: 'hi', limit: 101 }, { query: 'hi' },
  { mode: 'read' }, { mode: 'delete' },
  { files: [] }, { files: ['a'] }, { files: [1] },
  { config: { retries: 0 } }, { config: {} }, { config: { retries: -1 } },
  { when: '2026-01-01T00:00:00Z' }, { when: 'yesterday' },
  { id: null }, { id: 'x' }, { id: 7 },
  { a: 1.5 }, { a: 1.2 },
  { tags: ['a', 'a'] }, { tags: ['a', 'b'] },
  { choice: 'x' }, { choice: 1 }, { choice: true },
]

if (process.argv.includes('--verdicts')) {
  const provider = new AtaJsonSchemaValidator()
  const out = []
  for (const schema of SCHEMAS) {
    const validate = provider.getValidator(schema)
    for (const args of ARGS) out.push(validate(args).valid ? '1' : '0')
  }
  process.stdout.write(out.join(''))
  return
}

let checks = 0
function ok (name, cond) { assert.strictEqual(cond, true, name); checks++ }

// compileTools() in a process of its own, into a new directory.
function buildTools (tools) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ata-mcp-key-'))
  const built = spawnSync(process.execPath, ['-e', `
    const { compileTools } = require(${JSON.stringify(require.resolve('./build.js'))})
    compileTools({ tools: ${JSON.stringify(tools)}, outDir: ${JSON.stringify(dir)}, format: 'cjs' })
      .then((r) => process.stdout.write(JSON.stringify(r)))
  `], { encoding: 'utf8' })
  return { dir, result: JSON.parse(built.stdout || '{}') }
}

// --- contract ---------------------------------------------------------------
{
  const provider = new AtaJsonSchemaValidator()
  const validate = provider.getValidator({ type: 'object', properties: { n: { type: 'number' } }, required: ['n'] })

  const good = validate({ n: 1 })
  ok('accepts and returns the input as data', good.valid === true && good.data.n === 1)
  ok('no errorMessage when valid', good.errorMessage === undefined)

  const bad = validate({ n: 'x' })
  ok('rejects', bad.valid === false)
  ok('no data when invalid', bad.data === undefined)
  ok('errorMessage is a non-empty string', typeof bad.errorMessage === 'string' && bad.errorMessage.length > 0)

  ok('the validator is reusable', validate({ n: 2 }).valid === true && validate({}).valid === false)

  const schema = { type: 'object', properties: { n: { type: 'number' } } }
  ok('same schema object returns a working validator each time',
    provider.getValidator(schema)({ n: 1 }).valid === true && provider.getValidator(schema)({ n: 'x' }).valid === false)
}

// --- the detailed option ----------------------------------------------------
{
  const terse = new AtaJsonSchemaValidator().getValidator({ type: 'object', properties: { mode: { enum: ['read', 'write'] } } })
  const rich = new AtaJsonSchemaValidator({ detailed: true }).getValidator({ type: 'object', properties: { mode: { enum: ['read', 'write'] } } })
  const t = terse({ mode: 'delete' }).errorMessage
  const r = rich({ mode: 'delete' }).errorMessage
  ok('terse message names the location', t.includes('/mode'))
  // The reason the option exists: a failed tool call goes back to the model,
  // and a message that lists the allowed values can be acted on.
  ok('detailed message names the allowed values', /read/.test(r) && /write/.test(r))
  ok('detailed message names what arrived', /delete/.test(r))
}

// --- allErrors --------------------------------------------------------------
{
  const schema = { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } }, required: ['a', 'b'] }
  const one = new AtaJsonSchemaValidator().getValidator(schema)({})
  const all = new AtaJsonSchemaValidator({ allErrors: true }).getValidator(schema)({})
  ok('default reports one failure', one.errorMessage.split(';').length === 1)
  ok('allErrors reports more', all.errorMessage.split(';').length > 1)
}

// --- drop-in: the same verdicts as the providers the SDK ships ---------------
for (const [name, build] of [['cfworker', cfworkerProvider], ['ajv', ajvProvider]]) {
  let other
  try { other = build() } catch { console.log(`  (${name} not installed, comparison skipped)`); continue }
  const mine = new AtaJsonSchemaValidator()
  const disagreements = []
  for (const schema of SCHEMAS) {
    let a, b
    try { a = mine.getValidator(schema) } catch (e) { disagreements.push(`ata threw compiling ${JSON.stringify(schema)}: ${e.message}`); continue }
    try { b = other.getValidator(schema) } catch { continue }
    for (const args of ARGS) {
      const mineValid = a(args).valid
      const otherValid = b(args).valid
      if (mineValid !== otherValid) {
        disagreements.push(`${JSON.stringify(schema)} with ${JSON.stringify(args)}: ata=${mineValid} ${name}=${otherValid}`)
      }
    }
  }
  if (disagreements.length) {
    console.error(`FAIL: ${disagreements.length} verdicts differ from ${name}`)
    for (const d of disagreements.slice(0, 8)) console.error('  ' + d)
    process.exit(1)
  }
  ok(`same verdicts as the ${name} provider on ${SCHEMAS.length * ARGS.length} calls`, true)
}

// --- the reason this provider exists ---------------------------------------
// ajv compiles with `new Function`, which edge runtimes and a strict CSP do
// not allow. That is why the SDK carries a cfworker provider at all. This has
// to answer identically with code generation switched off.
{
  const run = (flags) => spawnSync(process.execPath, [...flags, __filename, '--verdicts'], { encoding: 'utf8' })
  const normal = run([])
  const blocked = run(['--disallow-code-generation-from-strings'])
  ok('runs with code generation blocked', blocked.status === 0)
  ok('identical verdicts with code generation blocked', normal.stdout === blocked.stdout && normal.stdout.length > 0)
}

// --- the ahead-of-time provider ---------------------------------------------
// On an edge runtime the runtime provider is the wrong half: measured on five
// tool schemas it costs about 85 KB gzipped and 12 ms of cold start, against
// 0.74 ms for compiled modules. What is checked here is that the compiled path
// answers the same way, says so when a schema was never compiled, and produces
// the same message as the runtime path.
{
  const TOOLS = {
    pick: {
      type: 'object', additionalProperties: false, required: ['status'],
      properties: { status: { enum: ['AWAITING_CLEARANCE', 'PART_SETTLED', 'CLOSED_OUT'] } },
    },
    search: {
      type: 'object', additionalProperties: false, required: ['query'],
      properties: { query: { type: 'string', minLength: 1 }, limit: { type: 'integer', minimum: 1, maximum: 100 } },
    },
  }
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ata-mcp-'))
  const built = require('node:child_process').spawnSync(process.execPath, ['-e', `
    const { compileTools } = require(${JSON.stringify(require.resolve('./build.js'))})
    compileTools({ tools: ${JSON.stringify(TOOLS)}, outDir: ${JSON.stringify(outDir)}, format: 'cjs' })
      .then((r) => process.stdout.write(JSON.stringify(r)))
  `], { encoding: 'utf8' })
  const result = JSON.parse(built.stdout || '{}')
  ok('both tools compiled', Array.isArray(result.compiled) && result.compiled.length === 2)
  ok('nothing was declined', Array.isArray(result.declined) && result.declined.length === 0)

  const index = require(result.index)
  const aot = new AtaAotJsonSchemaValidator(index, { detailed: true })
  const pick = aot.getValidator(TOOLS.pick)
  ok('the compiled validator accepts', pick({ status: 'CLOSED_OUT' }).valid === true)
  ok('the compiled validator rejects', pick({ status: 'paid in part' }).valid === false)

  // The whole point of the detailed form, and it has to survive compilation:
  // a standalone module carries `params` but not the `detail` the runtime
  // engine attaches, so the message is rebuilt from params and the document.
  const aotMsg = pick({ status: 'paid in part' }).errorMessage
  const rtMsg = new AtaJsonSchemaValidator({ detailed: true }).getValidator(TOOLS.pick)({ status: 'paid in part' }).errorMessage
  ok('the compiled path names every allowed value',
    ['AWAITING_CLEARANCE', 'PART_SETTLED', 'CLOSED_OUT'].every((v) => aotMsg.includes(v)))
  ok('the compiled path names what arrived', aotMsg.includes('paid in part'))
  ok('both providers word it identically', aotMsg === rtMsg)

  // A schema nobody compiled is a build that is out of step. Saying so beats
  // validating against the wrong thing or silently letting it through.
  let threw = null
  try { aot.getValidator({ type: 'object', properties: { nope: { type: 'string' } } }) } catch (e) { threw = e }
  ok('an uncompiled schema is refused', threw !== null && /no compiled validator/.test(threw.message))
  ok('the refusal names what is compiled', /pick/.test(threw.message) && /search/.test(threw.message))

  // Key order is not significant in JSON Schema, so the lookup cannot depend
  // on it. It hashes a canonical form for that reason.
  const reordered = { properties: TOOLS.search.properties, required: ['query'], additionalProperties: false, type: 'object' }
  ok('the lookup ignores key order', schemaKey(reordered) === schemaKey(TOOLS.search))
  ok('a reordered schema still resolves', aot.getValidator(reordered)({ query: 'hi' }).valid === true)

  fs.rmSync(outDir, { recursive: true, force: true })
}

// --- two schemas with one key ------------------------------------------------
// The key is 32 bits and a length. These two schemas differ in their bounds
// and have the same key, so a lookup that trusted the key checked `refund`
// against `pay`: 1200 passed, 4000 was refused.
{
  const bounds = (minimum, maximum) => ({ type: 'object', properties: { amount: { type: 'integer', minimum, maximum } }, required: ['amount'] })
  const PAY = bounds(1119, 3182)
  const REFUND = bounds(1346, 4453)
  // If the key function changes, this pair is no longer a collision and the
  // checks below would pass for nothing: find a new pair.
  ok('the two schemas have one key', schemaKey(PAY) === schemaKey(REFUND))

  const build = buildTools
  const verdicts = (validate) => [1200, 2000, 4000].map((amount) => validate({ amount }).valid).join()

  // Built with one of them, asked for the other: a schema that changed after
  // the build. It is a miss, as any other schema nobody compiled.
  const alone = build({ pay: PAY })
  const index = require(alone.result.index)
  const aot = new AtaAotJsonSchemaValidator(index)
  ok('the compiled schema resolves', verdicts(aot.getValidator(PAY)) === 'true,true,false')
  let threw = null
  try { aot.getValidator(REFUND) } catch (e) { threw = e }
  ok('a schema with the key of a compiled one is refused', threw !== null && /no compiled validator/.test(threw.message))
  const falling = new AtaAotJsonSchemaValidator(index, { onMissing: 'compile' })
  ok("under 'compile' it goes to the fallback", verdicts(falling.getValidator(REFUND)) === 'false,true,true')

  // Built with both: one key, two entries, each tool its own schema.
  const both = build({ pay: PAY, refund: REFUND })
  ok('both are compiled', both.result.compiled.length === 2 && both.result.declined.length === 0)
  const pair = require(both.result.index)
  ok('the index keeps both under the one key', Object.keys(pair).length === 1 && Object.values(pair)[0].length === 2)
  const shared = new AtaAotJsonSchemaValidator(pair)
  ok('pay is checked against pay', verdicts(shared.getValidator(PAY)) === 'true,true,false')
  ok('refund is checked against refund', verdicts(shared.getValidator(REFUND)) === 'false,true,true')
  threw = null
  try { shared.getValidator(bounds(1, 2)) } catch (e) { threw = e }
  ok('the refusal names both', threw !== null && /pay/.test(threw.message) && /refund/.test(threw.message))

  // Two tools with the same schema are one entry.
  const twins = build({ pay: PAY, payAgain: { required: ['amount'], properties: PAY.properties, type: 'object' } })
  const twinIndex = require(twins.result.index)
  ok('two tools with one schema share an entry', twins.result.compiled.length === 2 && Object.keys(twinIndex).length === 1 && !Array.isArray(Object.values(twinIndex)[0]))
  ok('and it answers for the schema', verdicts(new AtaAotJsonSchemaValidator(twinIndex).getValidator(PAY)) === 'true,true,false')

  // An index written before the text was kept cannot be checked, and says so
  // under either setting.
  const old = {}
  for (const [key, entry] of Object.entries(index)) old[key] = { name: entry.name, module: entry.module }
  for (const options of [undefined, { onMissing: 'compile' }]) {
    threw = null
    try { new AtaAotJsonSchemaValidator(old, options).getValidator(PAY) } catch (e) { threw = e }
    ok(`an index without texts is refused${options ? " under 'compile'" : ''}`, threw !== null && /re-run the build/.test(threw.message))
  }

  for (const b of [alone, both, twins]) fs.rmSync(b.dir, { recursive: true, force: true })
}

// --- two schemas with one $id ------------------------------------------------
// A server can give two tools schemas with the same `$id`, or change a tool's
// schema and keep its `$id`. A provider that looks a validator up by `$id`
// checks the second against the first: its valid input is refused and the
// first one's input passes for it. Each schema is checked as itself here.
{
  const named = (field) => ({ $id: 'https://example.com/args', type: 'object', properties: { [field]: { type: 'string' } }, required: [field] })
  const CITY = named('city')
  const COUNTRY = named('country')
  const verdicts = (validate) => [{ city: 'Paris' }, { country: 'France' }].map((input) => validate(input).valid).join()

  const provider = new AtaJsonSchemaValidator()
  ok('the first schema is checked as itself', verdicts(provider.getValidator(CITY)) === 'true,false')
  ok('the second, with the same $id, as itself', verdicts(provider.getValidator(COUNTRY)) === 'false,true')
  ok('and the first again afterwards', verdicts(provider.getValidator(CITY)) === 'true,false')

  // The same tool after its schema changed: a new object, the old `$id`.
  ok('a changed schema that keeps its $id is the new one', verdicts(provider.getValidator(named('country'))) === 'false,true')

  const built = buildTools({ city: CITY, country: COUNTRY })
  const index = require(built.result.index)
  ok('both compile to entries of their own', built.result.compiled.length === 2 && Object.keys(index).length === 2)
  const aot = new AtaAotJsonSchemaValidator(index)
  ok('compiled: the first schema as itself', verdicts(aot.getValidator(CITY)) === 'true,false')
  ok('compiled: the second as itself', verdicts(aot.getValidator(COUNTRY)) === 'false,true')
  fs.rmSync(built.dir, { recursive: true, force: true })
}

// --- the /aot entry carries nothing ----------------------------------------
{
  const { AtaAotJsonSchemaValidator: AotOnly } = require('./aot.js')
  for (const f of ['aot.js', 'key.js', 'render.js']) {
    const src = fs.readFileSync(path.join(__dirname, f), 'utf8')
    const reqs = (src.match(/require\('([^']+)'\)/g) || []).map((r) => r.slice(9, -2))
    ok(`${f} requires only its siblings`, reqs.every((r) => r === './key.js' || r === './render.js'))
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ata-mcp-aot-'))
  const schema = { type: 'object', required: ['n'], properties: { n: { type: 'integer', minimum: 1 } } }
  const built = spawnSync(process.execPath, ['-e', `
    const { compileTools } = require(${JSON.stringify(require.resolve('./build.js'))})
    compileTools({ tools: { count: ${JSON.stringify(schema)} }, outDir: ${JSON.stringify(dir)}, format: 'cjs' }).then((r) => process.stdout.write(r.index))
  `], { encoding: 'utf8' })
  const index = require(built.stdout.trim())
  const aot = new AotOnly(index, { detailed: true })
  const check = aot.getValidator(schema)
  ok('/aot validates through the compiled module', check({ n: 2 }).valid === true && check({ n: 0 }).valid === false)
  ok('/aot message is the detailed one', /found 0/.test(check({ n: 0 }).errorMessage))
  let threw = false
  try { new AotOnly(index, { onMissing: 'compile' }) } catch (e) { threw = /fallback/.test(e.message) }
  ok("/aot refuses onMissing 'compile' without a fallback", threw)
  const withFallback = new AotOnly(index, { onMissing: 'compile', fallback: new AtaJsonSchemaValidator() })
  ok('/aot hands a missing schema to the fallback', withFallback.getValidator({ type: 'string' })(3).valid === false)
  const main = new AtaAotJsonSchemaValidator(index, { onMissing: 'compile' })
  ok("the main entry's class supplies the runtime provider for 'compile'", main.getValidator({ type: 'string' })('x').valid === true)
}

console.log(`ata-mcp: ${checks} checks passed`)
