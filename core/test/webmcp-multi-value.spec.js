import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'

import { compile } from '../src/compile/index.js'
import { StatefulLayout } from '../src/state/index.js'
import { WebMCP } from '../src/webmcp/index.js'

// Fields holding several values in one select, as application configurations declare them:
// a list of datasets picked whole from a remote list (an array of objects with getItems, no
// item form), and a list of column values picked from another remote list.
const datasets = [
  { href: 'http://example.com/datasets/a', title: 'Communes', id: 'a', schema: [{ key: 'niveau' }] },
  { href: 'http://example.com/datasets/b', title: 'Equipements', id: 'b', schema: [{ key: 'type' }] }
]
const values = [{ value: 'COM', label: 'Commune' }, { value: 'EPCI', label: 'EPCI' }, { value: 'DEP', label: 'Département' }]

const schema = {
  type: 'object',
  properties: {
    datasets: {
      type: 'array',
      title: 'Datasets',
      layout: { getItems: { url: 'http://example.com/datasets?select=id,title,schema', qSearchParam: 'q', itemKey: 'data.href', itemTitle: 'data.title', itemsResults: 'data.results' } },
      items: { type: 'object', additionalProperties: false, properties: { href: { type: 'string' }, title: { type: 'string' }, id: { type: 'string' }, schema: { type: 'array' } } }
    },
    filter: {
      type: 'object',
      properties: {
        values: {
          type: 'array',
          title: 'Values',
          items: { type: 'string' },
          layout: { getItems: { url: 'http://example.com/values?q={q}', itemKey: 'data.value', itemTitle: 'data.label' } }
        }
      }
    }
  }
}

/** @param {string} url */
const fetch = async (url) => {
  if (url.startsWith('http://example.com/datasets')) return { results: datasets }
  if (url.startsWith('http://example.com/values')) return values
  throw new Error(`unexpected url ${url}`)
}

/** @param {Record<string, unknown>} [data] */
const form = (data = {}) => {
  const compiled = compile(schema)
  const layout = new StatefulLayout(compiled, compiled.skeletonTrees[compiled.mainTree], { validateOn: 'input', debounceInputMs: 0, fetch }, structuredClone(data))
  const webmcp = new WebMCP(layout, { dataTitle: 'config' })
  return { layout, tools: Object.fromEntries(webmcp.getTools().map((t) => [t.name, t])) }
}

/**
 * @param {Record<string, any>} tools
 * @param {string} name
 * @param {any} args
 * @returns {Promise<string>}
 */
const run = async (tools, name, args) => {
  const res = await tools[name].execute(args)
  return res.content.map((/** @type {any} */ p) => p.text ?? '').join('')
}

describe('webmcp fields holding several values picked from suggestions', () => {
  it('should add each picked object to the list, not replace the list with it', async () => {
    const { tools, layout } = form()
    await run(tools, 'getFieldSuggestions', { path: '/datasets' })
    const first = await run(tools, 'setFieldValue', { path: '/datasets', suggestionIndex: 0, suggestionTitle: 'Communes' })
    assert.ok(!first.startsWith('Error'), first)
    assert.deepEqual(/** @type {any} */(layout.data).datasets.map((/** @type {any} */ d) => d.href), ['http://example.com/datasets/a'], first)
    assert.match(first, /added/, first)
    assert.match(first, /form is valid/, first)
    const second = await run(tools, 'setFieldValue', { path: '/datasets', suggestionIndex: 1, suggestionTitle: 'Equipements' })
    assert.deepEqual(/** @type {any} */(layout.data).datasets.map((/** @type {any} */ d) => d.href), ['http://example.com/datasets/a', 'http://example.com/datasets/b'], second)
    assert.equal(layout.valid, true)
  })

  it('should not add twice a suggestion the list already holds', async () => {
    const { tools, layout } = form({ datasets: [{ href: 'http://example.com/datasets/a', title: 'Communes', id: 'a' }] })
    await run(tools, 'getFieldSuggestions', { path: '/datasets' })
    const again = await run(tools, 'setFieldValue', { path: '/datasets', suggestionIndex: 0 })
    assert.equal(/** @type {any} */(layout.data).datasets.length, 1, again)
    assert.match(again, /already/, again)
  })

  it('should refuse one object written as the value of a list, and say how to add it', async () => {
    const { tools, layout } = form()
    const refused = await run(tools, 'setFieldValue', { path: '/datasets', value: datasets[0] })
    assert.match(refused, /^Error: /, refused)
    assert.match(refused, /suggestionIndex/, refused)
    assert.match(refused, /editArray/, refused)
    assert.equal(/** @type {any} */(layout.data).datasets, undefined)
  })

  it('should keep the values written as a list', async () => {
    const { tools, layout } = form()
    const written = await run(tools, 'setFieldValue', { path: '/filter/values', value: ['COM'] })
    assert.ok(!written.startsWith('Error'), written)
    assert.deepEqual(/** @type {any} */(layout.data).filter.values, ['COM'])
  })

  it('should add a picked value to the values already there', async () => {
    const { tools, layout } = form({ filter: { values: ['COM'] } })
    await run(tools, 'getFieldSuggestions', { path: '/filter/values' })
    const picked = await run(tools, 'setFieldValue', { path: '/filter/values', suggestionIndex: 1, suggestionTitle: 'EPCI' })
    assert.ok(!picked.startsWith('Error'), picked)
    assert.deepEqual(/** @type {any} */(layout.data).filter.values, ['COM', 'EPCI'], picked)
    assert.doesNotMatch(picked, /coerced/, picked)
  })

  it('should add, remove and move the values of a multi-value field with editArray', async () => {
    const { tools, layout } = form({ filter: { values: ['COM'] } })
    const added = await run(tools, 'editArray', { path: '/filter/values', action: 'add', value: 'DEP' })
    assert.ok(!added.startsWith('Error'), added)
    assert.deepEqual(/** @type {any} */(layout.data).filter.values, ['COM', 'DEP'], added)
    const moved = await run(tools, 'editArray', { path: '/filter/values', action: 'move', from: 1, to: 0 })
    assert.deepEqual(/** @type {any} */(layout.data).filter.values, ['DEP', 'COM'], moved)
    const removed = await run(tools, 'editArray', { path: '/filter/values', action: 'remove', index: 1 })
    assert.deepEqual(/** @type {any} */(layout.data).filter.values, ['DEP'], removed)
    assert.match(removed, /DEP/, removed)
  })

  it('should refuse to add no value to a multi-value field, and say how to pick one', async () => {
    // an empty list item makes sense in a list of forms, not in a list of values: it stored undefined
    const { tools, layout } = form({ filter: { values: ['COM'] } })
    const answer = await run(tools, 'editArray', { path: '/filter/values', action: 'add' })
    assert.match(answer, /^Error/, answer)
    assert.match(answer, /getFieldSuggestions/, answer)
    assert.match(answer, /suggestionIndex/, answer)
    assert.match(answer, /value/, answer)
    assert.deepEqual(/** @type {any} */(layout.data).filter.values, ['COM'])
  })

  it('should name the paths whose suggestions are memorized when a pick names another one', async () => {
    const { tools } = form()
    await run(tools, 'getFieldSuggestions', { path: '/datasets' })
    const refused = await run(tools, 'setFieldValue', { path: '/filter/values', suggestionIndex: 0 })
    assert.match(refused, /no suggestion memorized for path "\/filter\/values"/, refused)
    assert.match(refused, /\/datasets/, refused)
  })
})
