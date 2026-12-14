import { describe, it } from 'node:test'
import { strict as assert } from 'node:assert'
import { writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { compile } from '../src/index.js'
import { serialize } from '../src/compile/serialize.js'
import { isCompObject } from '@json-layout/vocabulary'

describe('compile schema function', () => {
  it('should compile simple schemas', () => {
    const compiled = compile({ type: 'string' })
    assert.ok(compiled)
  })

  it('should compile schemas declaring another $schema dialect with the default ajv', () => {
    for (const $schema of ['http://json-schema.org/draft-07/schema#', 'https://json-schema.org/draft/2020-12/schema']) {
      const schema = { $schema, type: 'object', properties: { str1: { type: 'string', minLength: 2 } } }
      const compiled = compile(schema)
      const validate = compiled.validates[compiled.mainTree]
      assert.equal(validate({ str1: 'ab' }), true)
      assert.equal(validate({ str1: 'a' }), false)
      assert.equal(schema.$schema, $schema)
    }
  })

  it('compiles the validates of a live layout without ajv\'s code optimizer, by default', () => {
    const compiled = compile({ type: 'string' })
    assert.ok(!compiled.options.ajv.opts.code.optimize, 'off (ajv stores false as 0)')
    const kept = compile({ type: 'string' }, { ajvOptions: { code: { optimize: 1 } } })
    assert.equal(kept.options.ajv.opts.code.optimize, 1)
  })

  it('validates the same without ajv\'s code optimizer', () => {
    const schema = { type: 'object', required: ['str1'], properties: { str1: { type: 'string', minLength: 2, pattern: '^[a-z]+$' }, n: { type: 'integer', minimum: 0 } } }
    const live = compile(schema).validates
    const optimized = compile(schema, { ajvOptions: { code: { optimize: 1 } } }).validates
    for (const data of [{ str1: 'ab' }, { str1: 'a' }, { str1: 'AB' }, {}, { str1: 'ab', n: -1 }, { str1: 'ab', n: 2 }]) {
      const pointer = Object.keys(live)[0]
      assert.equal(live[pointer](data), optimized[pointer](data), JSON.stringify(data))
      assert.deepEqual(live[pointer].errors, optimized[pointer].errors)
    }
  })

  it('serializes optimized code, whatever the live compile skipped', async () => {
    const schema = { type: 'object', required: ['str1'], properties: { str1: { type: 'string', minLength: 2 }, list: { type: 'array', items: { type: 'object', properties: { a: { type: 'string' } } } } } }
    const fromLive = await serialize(compile(schema))
    const fromOptimized = await serialize(compile(schema, { ajvOptions: { code: { optimize: 1 } } }))
    assert.equal(fromLive, fromOptimized)
  })

  it('should support serializing the compiled layout', async () => {
    const compiledLayout = compile({ type: 'string', layout: { if: "mode == 'read'" }, format: 'date-time' })
    const code = await serialize(compiledLayout)
    assert.ok(code)
    const filePath = resolve('tmp/compiled.js')
    await writeFile(filePath, code + '\nexport default compiledLayout;')
    const serializedLayout = (await import(filePath)).default
    assert.deepEqual(serializedLayout.skeletonTrees[serializedLayout.mainTree], compiledLayout.skeletonTrees[compiledLayout.mainTree])
    assert.deepEqual(serializedLayout.normalizedLayouts, compiledLayout.normalizedLayouts)
  })

  it('should support serializing a slightly more complex layout', async () => {
    const compiledLayout = compile({
      type: 'object',
      required: ['str1'],
      properties: {
        str1: { $ref: '#/$defs/str1' },
        oneOf1: { $ref: 'https://test.com/oneof1' }
      },
      $defs: {
        str1: {
          type: 'string'
        }
      }
    }, {
      ajvOptions: {
        schemas: [{
          $id: 'https://test.com/oneof1',
          type: 'object',
          oneOf: [{
            title: 'One of 1',
            required: ['str1'],
            properties: {
              str1: { type: 'string' },
            }
          }, {
            title: 'One of 2',
            required: ['str2'],
            properties: {
              str2: { type: 'string' },
            }
          }]
        }]
      }
    })
    const code = await serialize(compiledLayout)
    assert.ok(code)
    const filePath = resolve('tmp/compiled2.js')
    await writeFile(filePath, code + '\nexport default compiledLayout;')
    const serializedLayout = (await import(filePath)).default
    assert.deepEqual(serializedLayout.skeletonTrees[serializedLayout.mainTree], compiledLayout.skeletonTrees[compiledLayout.mainTree])
    assert.deepEqual(serializedLayout.normalizedLayouts, compiledLayout.normalizedLayouts)
  })

  // the ajv runtime helpers (ucs2length for minLength/maxLength, equal for uniqueItems) are CJS
  // modules, their default import is the exports object here (node) and the function in a rollup
  // build: the serialized code must work with both interops
  it('should serialize validates that use the ajv runtime helpers', async () => {
    const compiledLayout = compile({
      type: 'object',
      properties: {
        str1: { type: 'string', minLength: 2 },
        arr1: { type: 'array', uniqueItems: true, items: { type: 'object' } }
      }
    })
    const code = await serialize(compiledLayout)
    const filePath = resolve('tmp/compiled-runtime.js')
    await writeFile(filePath, code + '\nexport default compiledLayout;')
    const serializedLayout = (await import(filePath)).default
    const validate = serializedLayout.validates[compiledLayout.mainTree]
    assert.equal(validate({ str1: 'ab', arr1: [{ a: 1 }, { a: 2 }] }), true)
    assert.equal(validate({ str1: 'a' }), false)
    assert.equal(validate({ arr1: [{ a: 1 }, { a: 1 }] }), false)
  })

  it('should manage help as markdown content', async () => {
    const compiled = compile({ type: 'string', layout: { help: 'Please **help**!!' } })
    const layout = compiled.normalizedLayouts['_jl#']
    assert.ok(isCompObject(layout) && layout.comp === 'text-field')
    assert.equal(layout.help, '<p>Please <strong>help</strong>!!</p>')
  })

  it('should resolve refs', async () => {
    const compiled = compile({ type: 'object', properties: { str1: { $ref: '#/$defs/str1' } }, $defs: { str1: { type: 'string', title: 'String 1' } } })
    assert.ok(isCompObject(compiled.normalizedLayouts['_jl#/properties/str1']))
    assert.equal(compiled.normalizedLayouts['_jl#/properties/str1'].comp, 'text-field')
    assert.equal(compiled.normalizedLayouts['_jl#/properties/str1'].label, 'String 1')
  })
})
