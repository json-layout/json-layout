import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'

import { compile } from '../src/compile/index.js'
import { StatefulLayout } from '../src/state/index.js'
import { WebMCP } from '../src/webmcp/index.js'

// The settings of a list item a form shows only while the item is being edited, as an
// application configuration hides an element's format behind `if: '!summary'`.
const schema = {
  type: 'object',
  properties: {
    rows: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          format: { type: 'string', title: 'Format', layout: { if: '!summary' } }
        }
      }
    }
  }
}

describe('webmcp field hidden while its list item is folded', () => {
  it('should say what summary is and that the field can be written', async () => {
    const compiled = compile(schema)
    const layout = new StatefulLayout(compiled, compiled.skeletonTrees[compiled.mainTree], { validateOn: 'input', debounceInputMs: 0 }, { rows: [{ title: 'a' }, { title: 'b' }] })
    const tools = Object.fromEntries(new WebMCP(layout, { dataTitle: 'page', screen: false }).getTools().map((t) => [t.name, t]))
    const result = await tools.describeState.execute({ path: '/rows/1/format' })
    const text = result.content.map((/** @type {any} */ c) => c.text).join('')
    assert.match(text, /hidden until !summary/, text)
    assert.match(text, /list item/, text)
    assert.match(text, /setFieldValue on \/rows\/1\/format/, text)
    // what it says works
    await tools.setFieldValue.execute({ path: '/rows/1/format', value: 'LL' })
    assert.equal(/** @type {any} */(layout.data).rows[1].format, 'LL')
  })
})
