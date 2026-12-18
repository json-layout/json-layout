import { describe, it } from 'node:test'
import { strict as assert } from 'node:assert'

import { FormSession } from '../src/index.js'

const schema = {
  type: 'object',
  properties: {
    title: { type: 'string', title: 'Title' },
    text: { type: 'string', title: 'Text' },
    items: { type: 'array', title: 'Items', layout: 'list', items: { type: 'string' } }
  },
  required: ['title']
}

// a field whose options come from a remote list: a value no suggestion listed holds a save
const pickSchema = {
  type: 'object',
  properties: {
    title: { type: 'string', title: 'Title' },
    commune: { type: 'string', title: 'Commune', layout: { getItems: { url: 'http://example.com/communes?q={q}', itemsResults: 'data.results', itemKey: 'item.code' } } }
  },
  required: ['title']
}

/**
 * @param {unknown} doc - what the source holds first
 * @param {Partial<import('../src/session.js').SessionSpec>} [overrides]
 */
async function open (doc, overrides = {}) {
  /** @type {unknown[]} */
  const saved = []
  let loads = 0
  const session = new FormSession({
    title: 'doc',
    prefixName: 'form_',
    schema: async () => schema,
    load: async () => { loads += 1; return structuredClone(loads === 1 ? doc : { ...(/** @type {any} */(doc)), title: 'Changed on the server' }) },
    save: async (data) => { saved.push(data); return {} },
    ...overrides
  })
  await session.open()
  return { session, saved, loads: () => loads }
}

/**
 * @param {FormSession} session
 * @param {string} name
 */
function tool (session, name) {
  const found = session.getTools().find((t) => t.name === name)
  assert.ok(found, `tool ${name} exists`)
  return found
}

describe('FormSession.preview', () => {
  it('returns before and after of setFieldValue and leaves the session untouched', async () => {
    const { session } = await open({ title: 'A', text: 'one\ntwo', items: ['x'] })
    const p = await session.preview('form_setFieldValue', { path: '/text', value: 'one\ntwo\nthree' })
    assert.deepEqual(p.before, { title: 'A', text: 'one\ntwo', items: ['x'] })
    assert.equal(/** @type {any} */(p.after).text, 'one\ntwo\nthree')
    assert.equal(p.saves, false)
    assert.equal(p.unsavedIncluded, false)
    assert.deepEqual(session.data, { title: 'A', text: 'one\ntwo', items: ['x'] })
    assert.equal(session.modified, false)
  })

  it('measures a saving write against the server copy and says it includes unsaved edits', async () => {
    const { session, saved } = await open({ title: 'A', text: 'one', items: [] })
    await tool(session, 'form_setFieldValue').execute({ path: '/title', value: 'B' })
    const p = /** @type {any} */(await session.preview('form_setFieldValue', { path: '/text', value: 'two', save: true }))
    assert.equal(p.before.title, 'A')
    assert.equal(p.after.title, 'B')
    assert.equal(p.after.text, 'two')
    assert.equal(p.saves, true)
    assert.equal(p.unsavedIncluded, true)
    assert.equal(saved.length, 0, 'the spec\'s save function was not called')
    assert.equal(/** @type {any} */(session.data).text, 'one')
    assert.equal(session.modified, true)
  })

  it('does not save a write that leaves the form invalid, even when asked', async () => {
    const { session } = await open({ title: 'A', text: 'one', items: [] })
    const p = /** @type {any} */(await session.preview('form_setFieldValue', { path: '/title', value: '', save: true }))
    assert.equal(p.saves, false)
    assert.equal(p.before.title, 'A', 'session data, not the server copy')
    assert.equal(p.unsavedIncluded, false)
  })

  it('does not save on a read-only session', async () => {
    const { session } = await open({ title: 'A' }, { save: undefined })
    const p = await session.preview('form_setFieldValue', { path: '/text', value: 'x', save: true })
    assert.equal(p.saves, false)
  })

  it('saves every valid write of an auto-save session', async () => {
    const { session, saved } = await open({ title: 'A' }, { saveMode: 'auto' })
    const p = /** @type {any} */(await session.preview('form_setFieldValue', { path: '/text', value: 'x' }))
    assert.equal(p.saves, true)
    assert.equal(p.before.text, undefined)
    assert.equal(p.after.text, 'x')
    assert.equal(saved.length, 0)
  })

  it('gives what the real call gives for setData and editArray', async () => {
    for (const [name, args] of /** @type {Array<[string, any]>} */([
      ['form_setData', { data: { title: 'C' } }],
      ['form_editArray', { path: '/items', action: 'add', value: 'y' }]
    ])) {
      const a = await open({ title: 'A', text: 'one', items: ['x'] })
      const b = await open({ title: 'A', text: 'one', items: ['x'] })
      const p = await a.session.preview(name, structuredClone(args))
      const real = await tool(b.session, name).execute(structuredClone(args))
      assert.ok(!real.isError, name)
      assert.deepEqual(p.after, b.session.data, name)
      assert.notDeepEqual(p.after, p.before, name)
    }
  })

  it('compares the server copy with the session for saveForm', async () => {
    const { session, saved } = await open({ title: 'A', text: 'one', items: [] })
    await tool(session, 'form_setFieldValue').execute({ path: '/text', value: 'two' })
    const p = /** @type {any} */(await session.preview('form_saveForm'))
    assert.equal(p.before.text, 'one')
    assert.equal(p.after.text, 'two')
    assert.equal(p.saves, true)
    assert.equal(p.unsavedIncluded, true)
    assert.equal(saved.length, 0)
  })

  it('says no unsaved edits for a saveForm of an unmodified session', async () => {
    // the form drops the empty list when it loads: not an unsaved edit
    const { session } = await open({ title: 'A', text: 'one', items: [] })
    const p = /** @type {any} */(await session.preview('form_saveForm'))
    assert.equal(p.saves, true)
    assert.equal(p.unsavedIncluded, false)
  })

  it('reads the source again for reloadForm and leaves the session as it is', async () => {
    const { session, loads } = await open({ title: 'A', text: 'one', items: [] })
    await tool(session, 'form_setFieldValue').execute({ path: '/text', value: 'two' })
    const p = /** @type {any} */(await session.preview('form_reloadForm'))
    assert.equal(loads(), 2)
    assert.equal(p.before.text, 'two')
    assert.equal(p.after.title, 'Changed on the server')
    assert.equal(p.after.text, 'one')
    assert.equal(p.saves, false)
    assert.equal(/** @type {any} */(session.data).title, 'A')
    assert.equal(/** @type {any} */(session.data).text, 'two')
    assert.equal(session.modified, true)
  })

  it('refuses an unknown tool, a read tool and a write the core tool refuses', async () => {
    const { session } = await open({ title: 'A', text: 'one', items: [] })
    const data = structuredClone(session.data)
    await assert.rejects(session.preview('form_nope', {}), /form_nope/)
    await assert.rejects(session.preview('form_getData', {}), /form_getData/)
    await assert.rejects(session.preview('form_setFieldValue', { path: '/text' }), /value or suggestionIndex is required/)
    assert.deepEqual(session.data, data)
  })
})

describe('FormSession.preview with suggestions from a request', () => {
  const lineSchema = {
    type: 'object',
    properties: {
      nom: { type: 'string', title: 'Nom' },
      commune: {
        type: 'string',
        title: 'Commune',
        layout: { getItems: { url: 'http://example.com/communes?q={q}', itemsResults: 'data.results', itemKey: 'item.code', itemTitle: 'item.label' } }
      }
    },
    required: ['nom']
  }
  const fetch = async () => ({ results: [{ code: '44109', label: 'Nantes' }, { code: '44190', label: 'Saint-Sébastien-sur-Loire' }] })

  /** @returns {Promise<{ session: FormSession, saved: unknown[] }>} */
  async function openLine () {
    /** @type {unknown[]} */
    const saved = []
    const session = new FormSession({
      title: 'line',
      schema: async () => lineSchema,
      load: async () => ({ nom: 'Dojo' }),
      save: async (data) => { saved.push(data); return {} },
      options: { fetch }
    })
    await session.open()
    return { session, saved }
  }

  /**
   * @param {FormSession} session
   * @param {string} query
   * @returns {Promise<number>} the index of Saint-Sébastien
   */
  async function offer (session, query) {
    const result = await tool(session, 'getFieldSuggestions').execute({ path: '/commune', query })
    return Number(result.content[0].text.match(/\[(\d+)\] Saint-Sébastien/)?.[1])
  }

  it('counts a value offered earlier in the session as picked, even with other unsaved picks', async () => {
    const { session, saved } = await openLine()
    const index = await offer(session, 'Sébastien')
    await tool(session, 'setFieldValue').execute({ path: '/commune', suggestionIndex: index })
    const p = /** @type {any} */(await session.preview('setFieldValue', { path: '/nom', value: 'Judo club', save: true }))
    assert.equal(p.saves, true)
    assert.deepEqual(p.before, { nom: 'Dojo' }, 'the server copy')
    assert.deepEqual(p.after, { nom: 'Judo club', commune: '44190' })
    assert.equal(p.unsavedIncluded, true)
    assert.equal(saved.length, 0)
  })

  it('counts the value of a suggestion offered earlier as picked when the call writes it', async () => {
    const { session } = await openLine()
    await offer(session, 'Sébastien')
    const p = /** @type {any} */(await session.preview('setFieldValue', { path: '/commune', value: '44190', save: true }))
    assert.equal(p.saves, true)
    assert.deepEqual(p.before, { nom: 'Dojo' })
  })

  it('does not count a value typed from memory as picked', async () => {
    const { session } = await openLine()
    const p = await session.preview('setFieldValue', { path: '/commune', value: '44173', save: true })
    assert.equal(p.saves, false)
  })

  it('previews a suggestionIndex call and leaves the memorized suggestions as they were', async () => {
    const { session } = await openLine()
    const index = await offer(session, 'Sébastien')
    const p = /** @type {any} */(await session.preview('setFieldValue', { path: '/commune', suggestionIndex: index }))
    assert.equal(p.after.commune, '44190')
    assert.equal(/** @type {any} */(session.data).commune, undefined)
    // still usable by the real call: the preview did not consume the session's suggestions
    const real = await tool(session, 'setFieldValue').execute({ path: '/commune', suggestionIndex: index })
    assert.ok(!real.isError, real.content[0].text)
    assert.equal(/** @type {any} */(session.data).commune, '44190')
  })
})

describe('FormSession.preview of a save, against the server copy as the form holds it', () => {
  const withDefaults = {
    type: 'object',
    properties: {
      title: { type: 'string' },
      fluid: { type: 'boolean', default: false },
      tags: { type: 'array', items: { type: 'string' } },
      blocks: { type: 'array', items: { type: 'object', properties: { type: { type: 'string' }, mb: { type: 'integer', default: 0 } } } }
    },
    required: ['title']
  }
  const doc = { title: 'A', tags: [], blocks: [{ type: 'text' }] }

  it('an unedited document whose form adds defaults has no change and no unsaved edit', async () => {
    const { session } = await open(doc, { schema: async () => withDefaults })
    const p = await session.preview('form_saveForm')
    assert.deepEqual(p.before, p.after)
    assert.equal(p.unsavedIncluded, false)
    const w = await session.preview('form_setFieldValue', { path: '/fluid', value: false, save: true })
    assert.deepEqual(w.before, w.after)
    assert.equal(w.unsavedIncluded, false)
  })

  it('one edit is exactly that change', async () => {
    const { session } = await open(doc, { schema: async () => withDefaults })
    await tool(session, 'form_setFieldValue').execute({ path: '/title', value: 'B' })
    const p = /** @type {any} */(await session.preview('form_saveForm'))
    assert.deepEqual({ ...p.before, title: 'B' }, p.after)
    assert.equal(p.unsavedIncluded, true)
  })

  it('lists the static defaults a save stores where the server copy lacks them', async () => {
    const { session } = await open(doc, { schema: async () => withDefaults })
    const p = await session.preview('form_saveForm')
    assert.deepEqual(p.defaultsStored, ['/blocks/0/mb', '/fluid'])
    const w = await session.preview('form_setFieldValue', { path: '/title', value: 'B', save: true })
    assert.deepEqual(w.defaultsStored, ['/blocks/0/mb', '/fluid'])
    // a default the call itself changes is in the change, not in the list
    const v = await session.preview('form_setFieldValue', { path: '/fluid', value: true, save: true })
    assert.deepEqual(v.defaultsStored, ['/blocks/0/mb'])
    // a server copy holding every key: nothing to list
    const full = await open({ title: 'A', fluid: false, blocks: [{ type: 'text', mb: 0 }] }, { schema: async () => withDefaults })
    assert.deepEqual((await full.session.preview('form_saveForm')).defaultsStored, [])
  })

  it('lists for a write what storing it would store, and nothing for a reload', async () => {
    const { session } = await open(doc, { schema: async () => withDefaults, load: async () => structuredClone(doc) })
    assert.deepEqual((await session.preview('form_reloadForm')).defaultsStored, [])
    // a draft write stores nothing now, but an auto-save session or a later save would store these
    assert.deepEqual((await session.preview('form_setFieldValue', { path: '/title', value: 'B' })).defaultsStored, ['/blocks/0/mb', '/fluid'])
  })

  it('a reload that changes nothing but the load\'s defaults has no change', async () => {
    const { session } = await open(doc, { schema: async () => withDefaults, load: async () => structuredClone(doc) })
    const p = await session.preview('form_reloadForm')
    assert.deepEqual(p.before, p.after)
  })

  it('a reload of an unchanged copy refills computed defaults and consts as the session holds them', async () => {
    const s = {
      type: 'object',
      properties: {
        title: { type: 'string' },
        slug: { type: 'string', layout: { getDefaultData: 'rootData.title + "-slug"' } },
        v: { type: 'string', const: 'k' },
        fluid: { type: 'boolean', default: false }
      }
    }
    const stored = { title: 'A' }
    const { session } = await open(stored, { schema: async () => s, load: async () => structuredClone(stored) })
    const p = await session.preview('form_reloadForm')
    assert.deepEqual(p.before, p.after)
    assert.deepEqual(session.asLoaded(stored), session.data)
    await tool(session, 'form_setFieldValue').execute({ path: '/title', value: 'B' })
    const edited = /** @type {any} */(await session.preview('form_reloadForm'))
    assert.deepEqual({ ...edited.after, title: 'B' }, edited.before)
  })

  it('a reload that drops an edit shows that edit only', async () => {
    const { session } = await open(doc, { schema: async () => withDefaults, load: async () => structuredClone(doc) })
    await tool(session, 'form_setFieldValue').execute({ path: '/title', value: 'B' })
    const p = /** @type {any} */(await session.preview('form_reloadForm'))
    assert.deepEqual({ ...p.after, title: 'B' }, p.before)
    assert.equal(p.after.title, 'A')
  })

  it('normalizeAdditive adds the load\'s defaults and drops its empty lists, leaving the session as it is', async () => {
    const { session } = await open(doc, { schema: async () => withDefaults })
    const revision = session.revision
    assert.deepEqual(session.normalizeAdditive(doc), session.data)
    assert.equal(session.revision, revision)
  })

  /**
   * The saveForm preview of an unedited document the load changes in a way the save carries.
   * @param {Record<string, any>} properties - added to a title field
   * @param {Record<string, any>} stored - what the server holds
   * @param {Record<string, any>} [extra] - schema keywords or form options
   */
  async function saveOfUnedited (properties, stored, extra = {}) {
    const { options, ...keywords } = extra
    const s = { type: 'object', properties: { title: { type: 'string' }, ...properties }, ...keywords }
    const { session, saved } = await open(stored, { schema: async () => s, ...(options ? { options } : {}) })
    const p = /** @type {any} */(await session.preview('form_saveForm'))
    const w = /** @type {any} */(await session.preview('form_setFieldValue', { path: '/title', value: 'B', save: true }))
    assert.deepEqual(w.before, stored)
    await tool(session, 'form_saveForm').execute({})
    // what the preview shows is what the save sends, against what the server held
    assert.deepEqual(p.after, saved[0])
    assert.deepEqual(p.before, stored)
    assert.notDeepEqual(p.before, p.after)
    assert.equal(p.unsavedIncluded, true)
    return p
  }

  it('shows the removal of a property the schema does not allow', async () => {
    await saveOfUnedited({}, { title: 'A', secret: 'kept' }, { additionalProperties: false })
  })

  it('shows the removal of an unknown property under removeAdditional unknown', async () => {
    await saveOfUnedited({}, { title: 'A', extra: 1 }, { options: { removeAdditional: 'unknown' } })
  })

  it('shows the removal of a read-only property the form removes', async () => {
    await saveOfUnedited({ owner: { type: 'string', readOnly: true } }, { title: 'A', owner: 'bob' }, { options: { readOnlyPropertiesMode: 'remove' } })
  })

  it('shows the removal of a property of the inactive if/then/else branch', async () => {
    await saveOfUnedited(
      { kind: { type: 'string', enum: ['a', 'b'] } },
      { title: 'A', kind: 'a', aField: 'x', bField: 'kept' },
      { if: { properties: { kind: { const: 'a' } } }, then: { properties: { aField: { type: 'string' } } }, else: { properties: { bField: { type: 'string' } } } }
    )
  })

  it('shows an empty string the form replaces with its default as a change', async () => {
    const p = await saveOfUnedited({ note: { type: 'string', default: 'dflt' } }, { title: 'A', note: '' })
    assert.equal(p.after.note, 'dflt')
  })

  it('hides static defaults inside list items, an empty list of a known item property, and a required object built from defaults', async () => {
    const s = {
      type: 'object',
      required: ['o'],
      properties: {
        title: { type: 'string' },
        items: { type: 'array', items: { type: 'object', properties: { a: { type: 'string' }, d: { type: 'string', default: 'x' }, l: { type: 'array', items: { type: 'string' } } } } },
        o: { type: 'object', properties: { b: { type: 'boolean' }, s: { type: 'string', default: 'd' } } }
      }
    }
    const { session } = await open({ title: 'A', items: [{ a: '1', l: [] }, { a: '2' }] }, { schema: async () => s })
    const p = await session.preview('form_saveForm')
    assert.deepEqual(p.before, p.after)
    assert.equal(p.unsavedIncluded, false)
  })

  it('shows a missing property filled by a computed default as an addition', async () => {
    const p = await saveOfUnedited({ slug: { type: 'string', layout: { getDefaultData: 'rootData.title + "-slug"' } } }, { title: 'A' })
    assert.equal(p.after.slug, 'A-slug')
  })

  it('shows a missing property filled by a generated default as an addition', async () => {
    const p = await saveOfUnedited({ id: { type: 'string', layout: { getDefaultData: 'crypto.randomUUID()' } } }, { title: 'A' })
    assert.equal(typeof p.after.id, 'string')
  })

  it('shows a missing property filled by a const as an addition', async () => {
    const p = await saveOfUnedited({ v: { type: 'string', const: 'k' } }, { title: 'A' })
    assert.equal(p.after.v, 'k')
  })

  it('shows the removal of an empty list the schema does not know', async () => {
    await saveOfUnedited({}, { title: 'A', extra: [] }, { additionalProperties: false })
  })

  it('shows the removal of an empty string, an empty object and a null', async () => {
    await saveOfUnedited({ note: { type: 'string' } }, { title: 'A', note: '' })
    await saveOfUnedited({ o: { type: 'object', properties: { a: { type: 'string' } } } }, { title: 'A', o: {} })
    await saveOfUnedited({ s: { type: 'string' } }, { title: 'A', s: null })
  })
})

describe('FormSession.revision', () => {
  const STALE = 'the form changed since this call was reviewed; call it again'
  const REF = { ref: { type: 'string', layout: { getItems: { url: 'http://example.test/items' } } } }
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20))

  /**
   * A session whose remote item requests wait until released.
   * @param {Record<string, any>} properties - added to a title field
   */
  async function openRemote (properties) {
    /** @type {(() => void)[]} */
    const releases = []
    /** @type {unknown[]} */
    const saved = []
    const session = new FormSession({
      title: 'doc',
      prefixName: 'form_',
      schema: async () => ({ type: 'object', properties: { title: { type: 'string' }, ...properties } }),
      load: async () => ({ title: 'A' }),
      save: async (data) => { saved.push(structuredClone(data)); return {} },
      options: { fetch: async () => { await new Promise((resolve) => { releases.push(() => resolve(undefined)) }); return [{ value: 'x', title: 'x' }] } }
    })
    await session.open()
    return { session, saved, release: () => releases.splice(0).forEach((r) => r()), pending: () => releases.length }
  }

  it('changes with the data and the server copy, not with a preview or a read', async () => {
    const { session } = await open({ title: 'A', text: 'one' })
    const r0 = session.revision
    assert.equal(typeof r0, 'string')
    const p = await session.preview('form_setFieldValue', { path: '/text', value: 'two' })
    assert.equal(p.revision, r0)
    await tool(session, 'form_getData').execute({})
    await tool(session, 'form_describeState').execute({})
    assert.equal(session.revision, r0)
    await tool(session, 'form_setFieldValue').execute({ path: '/text', value: 'two' })
    const r1 = session.revision
    assert.notEqual(r1, r0)
    await tool(session, 'form_saveForm').execute({})
    const r2 = session.revision
    assert.notEqual(r2, r1)
    await tool(session, 'form_reloadForm').execute({})
    assert.notEqual(session.revision, r2)
  })

  it('is changed by each write tool and by a create session emptying its form', async () => {
    const { session } = await open({ title: 'A', text: 'one', items: [] })
    for (const [name, args] of /** @type {[string, any][]} */([
      ['form_setFieldValue', { path: '/text', value: 'two' }],
      ['form_setData', { data: { text: 'three' } }],
      ['form_editArray', { path: '/items', action: 'add', value: 'y' }]
    ])) {
      const before = session.revision
      const r = await tool(session, name).execute(args)
      assert.ok(!r.isError, r.content[0].text)
      assert.notEqual(session.revision, before, name)
    }
    const create = await open(undefined, { load: undefined })
    await tool(create.session, 'form_setFieldValue').execute({ path: '/title', value: 'New' })
    const before = create.session.revision
    const saved = await tool(create.session, 'form_saveForm').execute({})
    assert.ok(!saved.isError, saved.content[0].text)
    assert.equal(/** @type {any} */(create.session.data)?.title, undefined, 'emptied')
    assert.notEqual(create.session.revision, before)
  })

  it('is changed by an asynchronous fill of the form after a preview', async () => {
    const { session, release } = await openRemote({ list: { type: 'array', items: { type: 'object', properties: { value: { type: 'string' } } }, layout: { comp: 'list', getItems: { url: 'http://example.test/items', itemValue: 'item' } } } })
    const { revision } = await session.preview('form_setFieldValue', { path: '/title', value: 'B', save: true })
    release()
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.ok(Array.isArray(/** @type {any} */(session.data).list), 'the list was filled')
    assert.notEqual(session.revision, revision)
    const r = await tool(session, 'form_setFieldValue').execute({ path: '/title', value: 'B', save: true }, { revision })
    assert.equal(r.content[0].text, STALE)
  })

  it('a draft landing while a reviewed save waits on a request runs after the save, which stores what was previewed', async () => {
    const { session, saved, release, pending } = await openRemote(REF)
    const previewing = session.preview('form_setFieldValue', { path: '/ref', value: 'x', save: true })
    await settle()
    release()
    const p = await previewing
    const storing = tool(session, 'form_setFieldValue').execute({ path: '/ref', value: 'x', save: true }, { revision: p.revision })
    await settle()
    assert.equal(pending(), 1, 'the storing call waits on its request')
    const draft = tool(session, 'form_setFieldValue').execute({ path: '/title', value: 'UNREVIEWED' })
    await settle()
    release()
    const r = await storing
    assert.ok(!r.isError, r.content[0].text)
    await draft
    assert.deepEqual(saved, [p.after])
    assert.equal(/** @type {any} */(session.data).title, 'UNREVIEWED')
  })

  it('a reviewed save queued behind a draft still waiting is refused', async () => {
    const { session, saved, release, pending } = await openRemote(REF)
    const { revision } = await session.preview('form_setFieldValue', { path: '/title', value: 'B', save: true })
    const draft = tool(session, 'form_setFieldValue').execute({ path: '/ref', value: 'x' })
    await settle()
    assert.equal(pending(), 1, 'the draft waits on its request')
    const storing = tool(session, 'form_setFieldValue').execute({ path: '/title', value: 'B', save: true }, { revision })
    await settle()
    release()
    await draft
    const r = await storing
    assert.equal(r.isError, true)
    assert.equal(r.content[0].text, STALE)
    assert.deepEqual(saved, [])
  })

  it('a write queued behind reloadForm applies to the reloaded form', async () => {
    for (const save of [false, true]) {
      const { session, saved } = await open({ title: 'A' })
      const reloading = tool(session, 'form_reloadForm').execute({})
      const writing = tool(session, 'form_setFieldValue').execute({ path: '/title', value: 'AFTER_RELOAD', ...(save ? { save } : {}) })
      assert.ok(!(await reloading).isError)
      const r = await writing
      assert.ok(!r.isError, r.content[0].text)
      assert.equal(/** @type {any} */(session.data).title, 'AFTER_RELOAD', `save: ${save}`)
      assert.deepEqual(saved, save ? [{ title: 'AFTER_RELOAD' }] : [])
    }
  })

  it('a saveForm queued behind reloadForm saves the reloaded form', async () => {
    const { session, saved } = await open({ title: 'A' })
    await tool(session, 'form_setFieldValue').execute({ path: '/title', value: 'B' })
    const reloading = tool(session, 'form_reloadForm').execute({})
    const saving = tool(session, 'form_saveForm').execute({})
    await reloading
    const r = await saving
    assert.ok(!r.isError, r.content[0].text)
    assert.deepEqual(saved, [{ title: 'Changed on the server' }])
  })

  it('a call refused or failing does not hold the calls after it', async () => {
    const { session } = await open({ title: 'A' })
    const stale = session.revision
    await tool(session, 'form_setFieldValue').execute({ path: '/title', value: 'B' })
    const refused = tool(session, 'form_saveForm').execute({}, { revision: stale })
    const failing = tool(session, 'form_setFieldValue').execute({ path: '/nope/deep', value: 1 })
    const next = tool(session, 'form_setFieldValue').execute({ path: '/title', value: 'C' })
    assert.equal((await refused).isError, true)
    await failing
    assert.ok(!(await next).isError)
    assert.equal(/** @type {any} */(session.data).title, 'C')
  })

  it('is never shared by two sessions', async () => {
    const a = await open({ title: 'A' })
    const b = await open({ title: 'A' })
    assert.notEqual(a.session.revision, b.session.revision)
  })

  it('refuses a saving write on a stale revision, applying nothing', async () => {
    const { session, saved } = await open({ title: 'A', text: 'one' })
    const { revision } = await session.preview('form_setFieldValue', { path: '/text', value: 'two', save: true })
    await tool(session, 'form_setFieldValue').execute({ path: '/title', value: 'B' })
    const r = await tool(session, 'form_setFieldValue').execute({ path: '/text', value: 'two', save: true }, { revision })
    assert.equal(r.isError, true)
    assert.equal(r.content[0].text, STALE)
    assert.equal(/** @type {any} */(session.data).text, 'one')
    assert.equal(saved.length, 0)
    const save = await tool(session, 'form_saveForm').execute({}, { revision })
    assert.equal(save.isError, true)
    assert.equal(save.content[0].text, STALE)
    assert.equal(saved.length, 0)
  })

  it('refuses any write of an auto-save session on a stale revision', async () => {
    const { session, saved } = await open({ title: 'A' }, { saveMode: 'auto' })
    const stale = session.revision
    await tool(session, 'form_setFieldValue').execute({ path: '/title', value: 'B' })
    const r = await tool(session, 'form_setFieldValue').execute({ path: '/title', value: 'C' }, { revision: stale })
    assert.equal(r.isError, true)
    assert.equal(/** @type {any} */(session.data).title, 'B')
    assert.equal(saved.length, 1)
  })

  it('runs a draft write on a stale revision, and a call with the current one or none', async () => {
    const { session, saved } = await open({ title: 'A', text: 'one' })
    const stale = session.revision
    await tool(session, 'form_setFieldValue').execute({ path: '/title', value: 'B' })
    const draft = await tool(session, 'form_setFieldValue').execute({ path: '/text', value: 'two' }, { revision: stale })
    assert.ok(!draft.isError)
    assert.equal(/** @type {any} */(session.data).text, 'two')
    const current = await tool(session, 'form_saveForm').execute({}, { revision: session.revision })
    assert.ok(!current.isError, current.content[0].text)
    assert.equal(saved.length, 1)
    const none = await tool(session, 'form_setFieldValue').execute({ path: '/text', value: 'three', save: true })
    assert.ok(!none.isError)
    assert.equal(saved.length, 2)
  })
})

describe('FormSession.preview of saveForm refusals', () => {
  it('throws on a read-only session', async () => {
    const { session } = await open({ title: 'A' }, { save: undefined })
    await assert.rejects(session.preview('form_saveForm'), /read-only/)
  })

  it('throws on an invalid form unless invalid saves are allowed', async () => {
    const { session } = await open({ title: 'A' })
    await tool(session, 'form_setFieldValue').execute({ path: '/title', value: '' })
    await assert.rejects(session.preview('form_saveForm'), /is not valid/)
    const lenient = await open({ title: 'A' }, { allowInvalid: true })
    await tool(lenient.session, 'form_setFieldValue').execute({ path: '/title', value: '' })
    assert.equal((await lenient.session.preview('form_saveForm')).saves, true)
  })

  it('throws while a list value was not picked from its suggestions', async () => {
    const { session } = await open({ title: 'A' }, { schema: async () => pickSchema, options: { fetch: async () => ({ results: [{ code: '44109' }] }) } })
    await tool(session, 'form_setFieldValue').execute({ path: '/commune', value: '44173' })
    await assert.rejects(session.preview('form_saveForm'), /not picked/)
  })
})
