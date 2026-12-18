import { describe, it } from 'node:test'
import { strict as assert } from 'node:assert'

import { FormSession, SAVE_MODES } from '../src/index.js'

const lineSchema = {
  type: 'object',
  properties: {
    nom: { type: 'string', title: 'Nom' },
    commune: {
      type: 'string',
      title: 'Commune',
      layout: { getItems: { url: 'http://example.com/communes?q={q}', itemsResults: 'data.results', itemKey: 'item.code', itemTitle: 'item.label' } }
    },
    activites: { type: 'array', items: { type: 'object', properties: { label: { type: 'string' } } } }
  },
  required: ['nom']
}

const fetch = async () => ({ results: [{ code: '44109', label: 'Nantes' }, { code: '44190', label: 'Saint-Sébastien-sur-Loire' }] })

/**
 * @param {Partial<import('../src/session.js').SessionSpec>} [overrides]
 * @returns {{ session: FormSession, saved: unknown[] }}
 */
function makeSession (overrides = {}) {
  /** @type {unknown[]} */
  const saved = []
  let version = 1
  const session = new FormSession({
    title: 'line',
    schema: async () => lineSchema,
    load: async () => ({ data: { nom: 'Dojo' }, version }),
    save: async (data) => { saved.push(data); version += 1; return { version } },
    options: { fetch },
    ...overrides
  })
  return { session, saved }
}

/**
 * @param {FormSession} session
 * @param {string} name
 * @param {any} [args]
 * @returns {Promise<any>}
 */
async function call (session, name, args) {
  const tool = session.getTools().find((t) => t.name === name)
  assert.ok(tool, `tool ${name} exists`)
  return tool.execute(args)
}

/**
 * @param {any} result
 * @returns {string}
 */
function textOf (result) {
  return (result.content ?? []).map((/** @type {any} */ part) => part.text).join('')
}

describe('FormSession save modes', () => {
  it('should announce its save modes', () => {
    assert.deepEqual([...SAVE_MODES], ['explicit', 'auto'])
  })

  it('should refuse an unknown save mode', () => {
    assert.throws(() => makeSession({ saveMode: /** @type {any} */('sometimes') }), /save mode/)
  })

  it('should refuse auto-save without a save function', () => {
    assert.throws(() => makeSession({ saveMode: 'auto', save: undefined }), /save function/)
  })
})

describe('FormSession explicit save with a write', () => {
  it('should offer a save option on the write tools only', async () => {
    const { session } = makeSession()
    await session.open()
    for (const tool of session.getTools()) {
      const properties = /** @type {any} */(tool.inputSchema)?.properties ?? {}
      assert.equal('save' in properties, ['setData', 'setFieldValue', 'editArray'].includes(tool.name), tool.name)
    }
    assert.match(session.getSkill(), /save: true/)
  })

  it('should offer no save option on a read-only session', async () => {
    const { session } = makeSession({ save: undefined })
    await session.open()
    for (const tool of session.getTools()) {
      assert.ok(!('save' in (/** @type {any} */(tool.inputSchema)?.properties ?? {})), tool.name)
    }
    assert.doesNotMatch(session.getSkill(), /save: true/)
    const text = textOf(await call(session, 'setFieldValue', { path: '/nom', value: 'Judo club', save: true }))
    assert.doesNotMatch(text, /saved/)
    assert.deepEqual(session.data, { nom: 'Judo club' })
  })

  it('should not save a write that does not ask for it', async () => {
    // 715eac0: a consumer saving whenever the form was valid destroyed a draft
    const { session, saved } = makeSession()
    await session.open()
    const text = textOf(await call(session, 'setFieldValue', { path: '/nom', value: 'Judo club' }))
    assert.equal(saved.length, 0)
    // but it says the edit is not saved yet: "form is valid" alone read as done
    assert.match(text, /\nnot saved: your edits stay in this session until you save them \(save: true on a write, or saveForm\)$/)
  })

  it('should save a valid write that asks for it', async () => {
    const { session, saved } = makeSession()
    await session.open()
    const result = await call(session, 'setFieldValue', { path: '/nom', value: 'Judo club', save: true })
    assert.ok(!result.isError)
    assert.match(textOf(result), /\nsaved, version 2$/)
    assert.deepEqual(saved, [{ nom: 'Judo club' }])
    assert.equal(session.modified, false)

    const added = textOf(await call(session, 'editArray', { path: '/activites', action: 'add', value: { label: 'judo' }, save: true }))
    assert.match(added, /saved, version 3/)
    assert.equal(saved.length, 2)
  })

  it('should not save an invalid write, and say so', async () => {
    const { session, saved } = makeSession()
    await session.open()
    const result = await call(session, 'setData', { data: { commune: '44109' }, merge: false, save: true })
    assert.equal(result.isError, true)
    const text = textOf(result)
    assert.match(text, /^not saved: the form is invalid/)
    assert.match(text, /\/nom/, 'the errors come with it')
    assert.equal(saved.length, 0)
  })

  it('should hold a save while a list value was not picked, saveForm too, until a listed value replaces it', async () => {
    const { session, saved } = makeSession()
    await session.open()
    const held = textOf(await call(session, 'setFieldValue', { path: '/commune', value: '44173', save: true }))
    assert.match(held, /not saved: \/commune value "44173" was not picked/)
    assert.match(held, /pick them with getFieldSuggestions/)
    assert.doesNotMatch(held, /saves anyway/)
    assert.equal(saved.length, 0)

    // as a person on screen, who can only pick a listed option: saveForm refuses, the edits stay
    const refused = await call(session, 'saveForm', {})
    assert.equal(refused.isError, true)
    assert.match(textOf(refused), /\/commune value "44173" was not picked/)
    assert.equal(saved.length, 0)
    assert.equal(session.data.commune, '44173', 'the edit stays in the session')

    // a value the suggestions listed lifts the hold
    await call(session, 'getFieldSuggestions', { path: '/commune', query: 'saint' })
    await call(session, 'setFieldValue', { path: '/commune', value: '44190' })
    const savedText = textOf(await call(session, 'saveForm', {}))
    assert.match(savedText, /Saved "line" \(version 2\)/)
    assert.doesNotMatch(savedText, /not picked/)
    assert.equal(saved.length, 1)
  })

  it('answers an error when save: true is held by an unpicked value', async () => {
    const { session, saved } = makeSession()
    await session.open()
    const result = await call(session, 'setFieldValue', { path: '/commune', value: '44173', save: true })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /^not saved:/)
    assert.equal(saved.length, 0)
    assert.equal(session.data.commune, '44173', 'the edit stays in the session')
    const data = textOf(await call(session, 'getData', {}))
    assert.match(data, /44173/)
  })

  it('answers an error when save: true is held by an invalid form', async () => {
    const { session, saved } = makeSession()
    await session.open()
    const result = await call(session, 'setData', { data: { commune: '44109' }, merge: false, save: true })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /^not saved:/)
    assert.equal(saved.length, 0)
    assert.equal(session.data.commune, '44109', 'the edit stays in the session')
  })

  it('answers an error when the save asked with a write is refused', async () => {
    const { session } = makeSession({ save: async () => { throw new Error('409 - unique constraint on nom, commune') } })
    await session.open()
    const result = await call(session, 'setFieldValue', { path: '/nom', value: 'Judo club', save: true })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /^not saved:/)
    assert.match(result.content[0].text, /unique constraint/)
    assert.equal(session.data.nom, 'Judo club', 'the edit stays in the session')
  })

  it('should save a picked list value', async () => {
    const { session, saved } = makeSession()
    await session.open()
    const listed = textOf(await call(session, 'getFieldSuggestions', { path: '/commune', query: 'Sébastien' }))
    const index = Number(listed.match(/\[(\d+)\] Saint-Sébastien/)?.[1])
    const text = textOf(await call(session, 'setFieldValue', { path: '/commune', suggestionIndex: index, save: true }))
    assert.match(text, /saved, version 2/)
    assert.deepEqual(saved, [{ nom: 'Dojo', commune: '44190' }])
  })
})

describe('FormSession auto save', () => {
  it('should have no saveForm and no save option, and say edits are saved as they go', async () => {
    const { session } = makeSession({ saveMode: 'auto' })
    await session.open()
    const tools = session.getTools()
    assert.ok(!tools.some((t) => t.name === 'saveForm'))
    assert.ok(tools.some((t) => t.name === 'reloadForm'))
    for (const tool of tools) {
      assert.ok(!('save' in (/** @type {any} */(tool.inputSchema)?.properties ?? {})), tool.name)
    }
    const skill = session.getSkill()
    assert.match(skill, /saved as/)
    assert.doesNotMatch(skill, /saveForm/)
  })

  it('should save a write that leaves the form valid', async () => {
    const { session, saved } = makeSession({ saveMode: 'auto' })
    await session.open()
    const text = textOf(await call(session, 'setFieldValue', { path: '/nom', value: 'Judo club' }))
    assert.match(text, /\nsaved, version 2$/)
    assert.deepEqual(saved, [{ nom: 'Judo club' }])
  })

  it('should not save a write that leaves the form invalid', async () => {
    const { session, saved } = makeSession({ saveMode: 'auto' })
    await session.open()
    const text = textOf(await call(session, 'setData', { data: { commune: '44109' }, merge: false }))
    assert.match(text, /not saved yet: the form is invalid/)
    assert.equal(saved.length, 0)
  })

  it('should only warn about a list value that was not picked', async () => {
    const { session, saved } = makeSession({ saveMode: 'auto' })
    await session.open()
    const text = textOf(await call(session, 'setFieldValue', { path: '/commune', value: '44173' }))
    assert.match(text, /was not among the suggestions/)
    assert.match(text, /saved, version 2/)
    assert.equal(saved.length, 1)
  })

  it('should coalesce writes landing during a save, the last valid data winning', async () => {
    /** @type {Array<{ data: unknown, resolve: (value: unknown) => void }>} */
    const pending = []
    /** @type {unknown[]} */
    const saved = []
    const { session } = makeSession({
      saveMode: 'auto',
      save: (data) => new Promise((resolve) => { pending.push({ data, resolve }) }).then(() => { saved.push(data) })
    })
    await session.open()
    const first = call(session, 'setFieldValue', { path: '/nom', value: 'A' })
    await waitUntil(() => pending.length === 1, 'the first save')
    /** @returns {any} */
    const queued = () => /** @type {any} */(session)._queuedSave
    const second = call(session, 'setFieldValue', { path: '/nom', value: 'B' })
    await waitUntil(() => queued()?.snapshot?.nom === 'B', 'the second write queued')
    const third = call(session, 'setFieldValue', { path: '/nom', value: 'C' })
    await waitUntil(() => queued()?.snapshot?.nom === 'C', 'the third write queued')
    const invalid = textOf(await call(session, 'setFieldValue', { path: '/nom', value: '' }))
    assert.match(invalid, /not saved yet/)
    // no overlapping save
    assert.equal(pending.length, 1)
    pending[0].resolve(undefined)
    await waitUntil(() => pending.length === 2, 'the queued save')
    assert.deepEqual(pending[1].data, { nom: 'C' })
    pending[1].resolve(undefined)
    const texts = (await Promise.all([first, second, third])).map(textOf)
    for (const text of texts) assert.match(text, /saved/)
    assert.deepEqual(saved, [{ nom: 'A' }, { nom: 'C' }])
  })

  it('should never overlap saves when writes land as a save settles, the newest data persisting last', async () => {
    let inFlight = 0
    let maxInFlight = 0
    /** @type {(() => void) | undefined} */
    let releaseFirst
    /** @type {unknown[]} */
    const saved = []
    const { session } = makeSession({
      saveMode: 'auto',
      save: async (data) => {
        inFlight += 1
        maxInFlight = Math.max(maxInFlight, inFlight)
        if (!saved.length && !releaseFirst) await new Promise((resolve) => { releaseFirst = () => resolve(undefined) })
        else await new Promise((resolve) => setImmediate(resolve))
        saved.push(data)
        inFlight -= 1
      }
    })
    await session.open()
    const writes = [call(session, 'setFieldValue', { path: '/nom', value: 'A' })]
    await waitUntil(() => !!releaseFirst, 'the first save')
    writes.push(call(session, 'setFieldValue', { path: '/nom', value: 'B' }))
    await waitUntil(() => /** @type {any} */(session)._queuedSave?.snapshot?.nom === 'B', 'the second write queued')
    releaseFirst?.()
    // writes landing on every microtask and tick around the settling of the first save
    for (let i = 0; i < 30; i++) {
      writes.push(call(session, 'setFieldValue', { path: '/nom', value: `C${i}` }))
      await Promise.resolve()
    }
    for (const text of (await Promise.all(writes)).map(textOf)) assert.match(text, /saved/)
    assert.equal(maxInFlight, 1, 'saves never overlap')
    assert.deepEqual(saved[saved.length - 1], { nom: 'C29' })
  })

  it('should refuse to auto-save a record being created', async () => {
    const { session } = makeSession({ saveMode: 'auto', load: async () => undefined })
    await assert.rejects(session.open(), /auto/)
  })
})

describe('FormSession create', () => {
  it('should start empty again after a successful save', async () => {
    const { session, saved } = makeSession({ load: undefined })
    await session.open()
    assert.deepEqual(session.data ?? {}, {})
    await call(session, 'getFieldSuggestions', { path: '/commune', query: 'Nantes' })
    const text = textOf(await call(session, 'setData', { data: { nom: 'Dojo', commune: '44109' }, save: true }))
    assert.match(text, /saved, version 2; the form is empty again for a new record/)
    assert.deepEqual(saved, [{ nom: 'Dojo', commune: '44109' }])
    assert.deepEqual(session.data ?? {}, {})
    assert.equal(session.modified, false)

    // a value never offered is still held for the next record
    const next = textOf(await call(session, 'setData', { data: { nom: 'Club', commune: '44173' }, save: true }))
    assert.match(next, /not saved: \/commune value "44173" was not picked/)

    // saveForm refuses it too; once a listed value replaces it, saveForm empties the form as a write's save does
    assert.equal((await call(session, 'saveForm', {})).isError, true)
    assert.equal(saved.length, 1)
    await call(session, 'setFieldValue', { path: '/commune', value: '44109' })
    const savedText = textOf(await call(session, 'saveForm', {}))
    assert.match(savedText, /the form is empty again for a new record/i)
    assert.equal(saved.length, 2)
  })

  it('keeps the suggestions offered before a create save as picked for the next records', async () => {
    const { session, saved } = makeSession({
      load: async () => ({ data: undefined, version: 1 }),
      options: { fetch: async () => ({ results: [{ code: '44143', label: 'A' }, { code: '44109', label: 'B' }] }) }
    })
    await session.open()
    await call(session, 'getFieldSuggestions', { path: '/commune', query: 'commune' })
    const first = textOf(await call(session, 'setData', { data: { nom: 'A', commune: '44143' }, save: true }))
    assert.match(first, /Saved|saved/)
    const second = textOf(await call(session, 'setData', { data: { nom: 'B', commune: '44109' }, save: true }))
    assert.match(second, /saved/)
    assert.doesNotMatch(second, /not picked/)
    assert.equal(saved.length, 2)
  })

  it('should empty the form even when an edit landed during the save, and say it was dropped', async () => {
    /** @type {(() => void) | undefined} */
    let release
    /** @type {unknown[]} */
    const saved = []
    const { session } = makeSession({
      load: undefined,
      save: async (data) => { await new Promise((resolve) => { release = () => resolve(undefined) }); saved.push(data) }
    })
    await session.open()
    const saving = call(session, 'setData', { data: { nom: 'Dojo' }, save: true })
    await waitUntil(() => !!release, 'the save')
    await call(session, 'setFieldValue', { path: '/commune', value: '44109' })
    release?.()
    const text = textOf(await saving)
    assert.match(text, /the form is empty again for a new record; an edit made while it was being saved was dropped/)
    assert.deepEqual(saved, [{ nom: 'Dojo' }])
    assert.deepEqual(session.data ?? {}, {})
  })

  it('should treat a load that returns no document as a create', async () => {
    const { session } = makeSession({ load: async () => undefined })
    await session.open()
    const text = textOf(await call(session, 'setFieldValue', { path: '/nom', value: 'Dojo', save: true }))
    assert.match(text, /the form is empty again for a new record/)
  })

  it('should keep the document of an edit session after a save', async () => {
    const { session } = makeSession()
    await session.open()
    const text = textOf(await call(session, 'setFieldValue', { path: '/nom', value: 'Judo club', save: true }))
    assert.doesNotMatch(text, /empty again/)
    assert.deepEqual(session.data, { nom: 'Judo club' })
  })
})

describe('FormSession server copy after a save', () => {
  /**
   * A save function that stores what it is given after the server's own derivation, the
   * way the portals API derives theme colours from the assisted-mode ones.
   * @param {(data: any) => any} derive
   * @param {{ withVersion?: boolean }} [opts]
   * @returns {Partial<import('../src/session.js').SessionSpec>}
   */
  const deriving = (derive, opts = {}) => {
    let version = 1
    return {
      save: async (data) => {
        version += 1
        const stored = derive(structuredClone(data))
        return opts.withVersion === false ? { data: stored } : { data: stored, version }
      }
    }
  }

  it('should adopt the copy the server returned and name the fields it changed', async () => {
    // portals parametres-du-portail: the API derived theme.colors from assistedModeColors
    // on save, getData kept the old colour until reloadForm, and a person lost a turn.
    const { session } = makeSession(deriving((data) => ({ ...data, commune: '44109' })))
    await session.open()

    const text = textOf(await call(session, 'setFieldValue', { path: '/nom', value: 'Judo club', save: true }))

    assert.deepEqual(session.data, { nom: 'Judo club', commune: '44109' })
    assert.match(text, /server changed 1 field\(s\) while saving: \/commune/)
    assert.equal(session.modified, false, 'the server copy is what the source holds')
    assert.equal(session.version, 2)
  })

  it('should count a value the server set as loaded, not as typed', async () => {
    // commune has remote suggestions: a value the agent never picked would hold the next
    // save, but this one came from the server
    const { session } = makeSession(deriving((data) => ({ ...data, commune: '44109' })))
    await session.open()
    await call(session, 'saveForm')

    const text = textOf(await call(session, 'setFieldValue', { path: '/nom', value: 'Autre', save: true }))

    assert.doesNotMatch(text, /not picked/)
  })

  it('should say nothing more when the server kept the document as sent', async () => {
    const { session } = makeSession(deriving((data) => data))
    await session.open()

    const text = textOf(await call(session, 'saveForm'))

    assert.doesNotMatch(text, /server changed/)
  })

  it('should accept a server copy without a version', async () => {
    const { session } = makeSession(deriving((data) => ({ ...data, commune: '44109' }), { withVersion: false }))
    await session.open()

    const text = textOf(await call(session, 'saveForm'))

    assert.deepEqual(session.data, { nom: 'Dojo', commune: '44109' })
    assert.match(text, /\/commune/)
    assert.equal(session.version, undefined)
  })

  it('should keep an edit made during the save and point to reloadForm for the server copy', async () => {
    /** @type {(value: unknown) => void} */
    let release = () => {}
    const { session } = makeSession({
      save: async (data) => {
        await new Promise((resolve) => { release = resolve })
        return { data: { .../** @type {object} */(data), commune: '44109' }, version: 2 }
      }
    })
    await session.open()

    const saving = call(session, 'saveForm')
    await waitUntil(() => session.status === 'saving', 'the save to start')
    await call(session, 'setFieldValue', { path: '/nom', value: 'Edited meanwhile' })
    release(undefined)
    const text = textOf(await saving)

    assert.deepEqual(session.data, { nom: 'Edited meanwhile' })
    assert.match(text, /\/commune/)
    assert.match(text, /reloadForm/)
  })

  it('should cap the changed paths it names', async () => {
    const many = Object.fromEntries(Array.from({ length: 44 }, (_, i) => [`f${i}`, i]))
    const { session } = makeSession(deriving((data) => ({ ...data, activites: [{ label: 'x' }], ...many })))
    await session.open()

    const text = textOf(await call(session, 'saveForm'))

    assert.match(text, /server changed 45 field\(s\)/)
    assert.match(text, /and 5 more under \/f39, \/f40, \/f41, \/f42, \/f43/)
  })

  it('should name the value the server put at each changed path', async () => {
    // portals' save added topics synced from the organization: named by path alone ("and 4
    // more"), the agent could not say what they were and the person discarded the draft
    const { session } = makeSession(deriving((data) => ({ ...data, activites: [{ label: 'Sport et loisirs' }] })))
    await session.open()

    const text = textOf(await call(session, 'saveForm'))

    assert.match(text, /\/activites = \[\{"label":"Sport et loisirs"\}\]/)
  })

  it('should still empty a create session, whatever the server returned', async () => {
    const { session } = makeSession({ load: async () => undefined, ...deriving((data) => ({ ...data, id: 'abc' })) })
    await session.open()

    const text = textOf(await call(session, 'setFieldValue', { path: '/nom', value: 'Dojo', save: true }))

    assert.match(text, /the form is empty again for a new record/)
    assert.doesNotMatch(text, /server changed/)
  })
})

/**
 * @param {() => boolean} predicate
 * @param {string} what
 */
async function waitUntil (predicate, what) {
  for (let i = 0; i < 100 && !predicate(); i++) await new Promise((resolve) => setImmediate(resolve))
  assert.ok(predicate(), `waited for ${what}`)
}
