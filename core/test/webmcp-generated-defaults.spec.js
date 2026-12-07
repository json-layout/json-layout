import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'

import { compile } from '../src/compile/index.js'
import { StatefulLayout } from '../src/state/index.js'
import { WebMCP } from '../src/webmcp/index.js'

// The layers of a map configuration: each item gets a generated uuid from its default data
// when the form creates it, and the application names its map layers after that uuid.
const schema = {
  type: 'object',
  properties: {
    layers: {
      type: 'array',
      title: 'Layers',
      items: {
        type: 'object',
        // folded, an item shows no field, as a map layer does
        layout: { switch: [{ if: '!summary', comp: 'section' }, { children: [] }], getDefaultData: '{ uuid: crypto.randomUUID(), kind: "default" }' },
        required: ['title'],
        properties: {
          title: { type: 'string', title: 'Title' },
          kind: { type: 'string', title: 'Kind' },
          colors: {
            type: 'object',
            title: 'Colors',
            properties: { type: { type: 'string', default: 'single' }, value: { type: 'string', default: '#888888' } }
          },
          filters: {
            type: 'array',
            items: { type: 'object', properties: { field: { type: 'string' }, operator: { type: 'string', default: 'in' } } }
          }
        }
      }
    }
  }
}

/** @param {Record<string, unknown>} [data] */
const form = (data = {}) => {
  const compiled = compile(schema)
  const layout = new StatefulLayout(compiled, compiled.skeletonTrees[compiled.mainTree], { validateOn: 'input', debounceInputMs: 0 }, structuredClone(data))
  const webmcp = new WebMCP(layout, { dataTitle: 'map' })
  const tools = Object.fromEntries(webmcp.getTools().map((t) => [t.name, t]))
  /**
   * @param {string} name
   * @param {any} args
   * @returns {Promise<string>}
   */
  const run = async (name, args) => {
    const res = await tools[name].execute(args)
    return res.content.map((/** @type {any} */ p) => p.text ?? '').join('')
  }
  return { layout, run, layers: () => /** @type {any[]} */(/** @type {any} */(layout.data).layers) }
}

const uuidPattern = /^[0-9a-f-]{36}$/

describe('webmcp list items get the keys the form generates for a new item', () => {
  it('should generate the uuid of each item written by setData', async () => {
    const { run, layers } = form()
    const answer = await run('setData', { data: { layers: [{ title: 'one' }, { title: 'two' }] } })
    assert.ok(!answer.startsWith('Error'), answer)
    const [one, two] = layers()
    assert.match(one.uuid, uuidPattern, JSON.stringify(layers()))
    assert.match(two.uuid, uuidPattern, JSON.stringify(layers()))
    assert.notEqual(one.uuid, two.uuid)
    // a default the agent could have chosen is not a generated key: left as written
    assert.equal(one.kind, undefined)
  })

  it('should give each item written by setData the defaults of its fields, as the form does for an item it creates', async () => {
    // a map layer written whole had no colors: the application failed on its first layer
    const { run, layers, layout } = form()
    await run('editArray', { path: '/layers', action: 'add', value: { title: 'edited' } })
    const activated = { ...layout.activatedItems }
    await run('setData', { data: { layers: [{ title: 'edited' }, { title: 'one', filters: [{ field: 'f' }] }, { title: 'two', colors: { value: '#ff0000' } }] } })
    const [, one, two] = layers()
    assert.deepEqual(one.colors, { type: 'single', value: '#888888' }, JSON.stringify(layers()))
    assert.deepEqual(two.colors, { type: 'single', value: '#ff0000' }, JSON.stringify(layers()))
    // the items of a list inside a written item too
    assert.deepEqual(one.filters, [{ field: 'f', operator: 'in' }], JSON.stringify(layers()))
    // the item being edited before stays the one being edited
    assert.deepEqual(layout.activatedItems, activated)
  })

  it('should generate the uuid of an item editArray adds with a value', async () => {
    const { run, layers } = form()
    const answer = await run('editArray', { path: '/layers', action: 'add', value: { title: 'one' } })
    assert.ok(!answer.startsWith('Error'), answer)
    assert.match(layers()[0].uuid, uuidPattern, JSON.stringify(layers()))
    // the added item stays the one being edited
    assert.match(answer, /Fields of the new item/, answer)
  })

  it('should keep the uuid an item already has, and leave untouched items alone', async () => {
    const { run, layers } = form({ layers: [{ title: 'loaded' }] })
    await run('setData', { data: { layers: [{ title: 'loaded' }, { title: 'kept', uuid: 'u1' }] } })
    assert.equal(layers()[1].uuid, 'u1')
    // the loaded item, re-sent unchanged, is not one this write created
    assert.equal(layers()[0].uuid, undefined, JSON.stringify(layers()))
  })
})
