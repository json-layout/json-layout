// compileStatic is meant to produce a serializable result

// import { Parser as ExprEvalParser } from 'expr-eval'
import errorsLocalize from '../i18n/errors/index.js'
import { messagesLocale } from '../i18n/index.js'
import { makeSkeletonTree } from './skeleton-tree.js'
import { resolveLocaleRefs } from './utils/resolve-refs.js'
import { resolveXI18n } from './utils/x-i18n.js'
import { clone } from '@json-layout/vocabulary'
import { fillOptions } from './options.js'

export { resolveLocaleRefs } from './utils/resolve-refs.js'
export { resolveXI18n } from './utils/x-i18n.js'
export { produceCompileOptions } from './options.js'

/**
 * @typedef {import('./types.js').SkeletonTree} SkeletonTree
 * @typedef {import('./types.js').SkeletonNode} SkeletonNode
 * @typedef {import('./types.js').CompiledLayout} CompiledLayout
 * @typedef {import('./types.js').CompileOptions} CompileOptions
 * @typedef {import('./types.js').PartialCompileOptions} PartialCompileOptions
 * @typedef {import('./types.js').CompiledExpression} CompiledExpression
 */

// @ts-ignore
// const exprEvalParser = new ExprEvalParser()

/**
 * @param {string} locale
 * @param {string} defaultLocale
 * @returns {(errors: import('ajv').ErrorObject[] | null | undefined) => void}
 */
function getLocalizeErrors (locale, defaultLocale) {
  return errorsLocalize[messagesLocale(locale, defaultLocale)]
}

/**
 * @param {object} _schema
 * @param {PartialCompileOptions} [partialOptions]
 * @returns {CompiledLayout}
 */
export function compile (_schema, partialOptions = {}) {
  const options = fillOptions(partialOptions)

  const schema = /** @type {import('ajv').SchemaObject} */(clone(_schema))
  schema.$id = schema.$id ?? '_jl'
  // ajv only knows the meta-schema of its own dialect and throws on any other $schema
  delete schema.$schema
  const getJSONRef = resolveLocaleRefs(schema, options.ajv, options.locale, options.defaultLocale)
  // always called: when xI18n is off this strips the annotations rather than applying
  // them, so a schema carrying them stays valid instead of failing to normalize
  resolveXI18n(schema, options.locale, options.defaultLocale, options.xI18n)

  /** @type {string[]} */
  const validatePointers = []
  /** @type {Record<string, import('@json-layout/vocabulary').NormalizedLayout>} */
  const normalizedLayouts = {}
  /** @type {import('@json-layout/vocabulary').Expression[]} */
  const expressionsDefinitions = []
  /** @type {Record<string, string[]>} */
  const validationErrors = {}
  /** @type {Record<string, import('./types.js').SkeletonTree>} */
  const skeletonTrees = {}
  /** @type {Record<string, import('./types.js').SkeletonNode>} */
  const skeletonNodes = {}

  // makeSkeletonTree also mutates the schema (adding some error messages)
  const mainTreePointer = `${schema.$id}#`
  // @ts-ignore
  skeletonTrees[mainTreePointer] = 'recursing'
  skeletonTrees[mainTreePointer] = makeSkeletonTree(
    schema,
    schema.$id,
    options,
    getJSONRef,
    skeletonTrees,
    skeletonNodes,
    validatePointers,
    validationErrors,
    normalizedLayouts,
    expressionsDefinitions,
    mainTreePointer,
    'main'
  )

  while (true) {
    let updatedPropertyKeys = false
    for (const skeletonNode of Object.values(skeletonNodes)) {
      for (const propertyKey of [...skeletonNode.propertyKeys]) {
        if (propertyKey.startsWith('$')) {
          const referencedNode = skeletonNodes[propertyKey.replace('$', '')]
          skeletonNode.propertyKeys = [...new Set(skeletonNode.propertyKeys.filter(p => p !== propertyKey).concat(referencedNode.propertyKeys))]
          updatedPropertyKeys = true
        }
      }
      for (const roPropertyKey of [...skeletonNode.roPropertyKeys]) {
        if (roPropertyKey.startsWith('$')) {
          const referencedNode = skeletonNodes[roPropertyKey.replace('$', '')]
          skeletonNode.roPropertyKeys = [...new Set(skeletonNode.roPropertyKeys.filter(p => p !== roPropertyKey).concat(referencedNode.roPropertyKeys))]
          updatedPropertyKeys = true
        }
      }
    }
    if (!updatedPropertyKeys) break
  }

  options.ajv.removeSchema(schema.$id) // just in case it was previously added
  options.ajv.addSchema(schema)

  const uriResolver = options.ajv.opts.uriResolver
  /** @type {Record<string, import('ajv').ValidateFunction>} */
  const validates = {}

  for (const pointer of validatePointers) {
    const fullPointer = uriResolver.resolve(schema.$id, pointer)
    validates[pointer] = options.ajv.compile({ $ref: fullPointer })
  }

  /** @type {CompiledExpression[]} */
  const expressions = []

  for (const expression of expressionsDefinitions) {
    const expressionsParams = expression.pure
      ? ['data', expression.dataAlias, 'options', 'context', 'display', 'layout', 'readOnly', 'summary', 'validates']
      : ['data', expression.dataAlias, 'options', 'context', 'display', 'layout', 'readOnly', 'summary', 'validates', 'rootData', 'parent']
    /* if (expression.type === 'expr-eval') {
      expressions.push(exprEvalParser.parse(expression.expr).toJSFunction(expressionsParams.join(',')))
    } */
    if (expression.type === 'js-fn') {
      // eslint-disable-next-line no-new-func
      expressions.push(/** @type {CompiledExpression} */(new Function(...expressionsParams, expression.expr)))
    }
    if (expression.type === 'js-eval') {
      // eslint-disable-next-line no-new-func
      expressions.push(/** @type {CompiledExpression} */(new Function(...expressionsParams, 'return (' + expression.expr + ')')))
    }
    if (expression.type === 'js-tpl') {
      // eslint-disable-next-line no-new-func
      expressions.push(/** @type {CompiledExpression} */(new Function(...expressionsParams, 'return `' + expression.expr + '`')))
    }
  }

  if (Object.keys(validationErrors).length) {
    console.error('JSON layout encountered some validation errors:', validationErrors)
  }

  return {
    options,
    schema,
    mainTree: mainTreePointer,
    agentGuide: typeof schema['x-agent-guide'] === 'string' ? schema['x-agent-guide'] : undefined,
    skeletonTrees,
    skeletonNodes,
    validates,
    validationErrors,
    normalizedLayouts,
    expressions,
    locale: options.locale,
    messages: options.messages,
    components: options.components,
    localizeErrors: getLocalizeErrors(options.locale, options.defaultLocale)
  }
}
