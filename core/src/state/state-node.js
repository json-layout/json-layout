import { isSwitchStruct, childIsCompositeCompObject, childIsSlotCompObject, isCompositeLayout, isFocusableLayout, isItemsLayout, isGetItemsExpression, isGetItemsFetch, isListLayout } from '@json-layout/vocabulary'
import { produce } from 'immer'
import debug from 'debug'
import { Display, getChildDisplay } from './utils/display.js'
import { shallowEqualArray, shallowProduceArray, shallowProduceObject } from './utils/immutable.js'
import { getRegexp } from './utils/regexps.js'
import { pathURL } from './utils/urls.js'
import { resolveDataPath, isNodeModified } from './utils/modified.js'

const logStateNode = debug('jl:state-node')
const logValidation = debug('jl:validation')
const logGetItems = debug('jl:get-items')

/**
 * @param {unknown} data
 * @returns {boolean}
 */
const isDataEmpty = (data) => {
  if (data === '' || data === undefined) return true
  if (Array.isArray(data) && !data.length) return true
  if (typeof data === 'object' && !Array.isArray(data) && !!data && Object.values(data).findIndex(prop => prop !== undefined) === -1) return true
  return false
}

/**
 * @param {unknown} data
 * @param {import('@json-layout/vocabulary').BaseCompObject} layout
 * @param {import('./types.js').StateNodeOptions} options
 * @returns {boolean}
 */
export const useDefaultData = (data, layout, options) => {
  if (options.defaultOn === 'missing' && data === undefined) return true
  if (options.defaultOn === 'empty' && isDataEmpty(data)) return true
  return false
}

// use Immer for efficient updating with immutability and no-op detection
/** @type {(draft: import('./types.js').StateNode, key: string | number, fullKey: string, parentFullKey: string | null, dataPath: string, parentDataPath: string | null, skeleton: import('../index.js').SkeletonNode, layout: import('@json-layout/vocabulary').BaseCompObject, width: number, cols: number, data: unknown, error: string | undefined, validated: boolean, options: import('./types.js').StateNodeOptions, titleDepth: number, autofocus: boolean, shouldLoadData: boolean, props: import('@json-layout/vocabulary').StateNodePropsLib, slots: import('@json-layout/vocabulary').Slots | undefined, itemsCacheKey: any, children: import('../index.js').StateNode[] | undefined, modified: boolean | undefined, childModified: boolean | undefined) => import('../index.js').StateNode} */
const produceStateNode = produce((draft, key, fullKey, parentFullKey, dataPath, parentDataPath, skeleton, layout, width, cols, data, error, validated, options, titleDepth, autofocus, shouldLoadData, props, slots, itemsCacheKey, children, modified, childModified) => {
  draft.messages = layout.messages ? produceStateNodeMessages(draft.messages || {}, layout.messages, options) : options.messages

  draft.key = key
  draft.fullKey = fullKey
  draft.parentFullKey = parentFullKey
  draft.dataPath = dataPath
  draft.parentDataPath = parentDataPath
  draft.skeleton = skeleton
  draft.layout = layout
  draft.width = width
  draft.options = options
  draft.titleDepth = titleDepth
  draft.cols = cols
  if (shouldLoadData || (draft.loading && draft.data === data)) draft.loading = true
  else delete draft.loading
  draft.data = data
  draft.error = error
  draft.itemsCacheKey = itemsCacheKey
  draft.childError = children && (children.findIndex(c => c.error || c.childError) !== -1)
  draft.modified = modified
  draft.childModified = childModified
  draft.validated = validated
  if (autofocus) {
    draft.autofocus = true
    delete draft.autofocusChild
  } else {
    delete draft.autofocus
    const autofocusChild = children?.find(c => c.autofocus)
    if (autofocusChild) draft.autofocusChild = autofocusChild.key
    else delete draft.autofocusChild
  }
  draft.props = props
  draft.slots = slots
  draft.children = children
})

/** @type {(draft: import('../i18n/types.js').LocaleMessages, layoutMessages: Partial<import('../i18n/types.js').LocaleMessages>, options: import('./types.js').StateNodeOptions) => import('../i18n/types.js').LocaleMessages} */
const produceStateNodeMessages = produce((draft, layoutMessages, options) => {
  Object.assign(draft, options.messages, layoutMessages)
})

/** @type {(draft: unknown[], children: import('../index.js').StateNode[]) => unknown[]} */
const produceStateNodeDataChildrenArray = produce((draft, children) => {
  for (const child of children) {
    const key = /** @type {number} */(child.key)
    if (child.data === undefined) delete draft[key]
    else draft[key] = child.data
  }
  // remove trailing undefined values from tuples
  while (draft.length && draft[draft.length - 1] === undefined) {
    draft.pop()
  }
})

/** @type {(draft: Record<string, unknown>[], parentDataPath: string, additionalPropertiesErrors?: import('ajv').ErrorObject[], propertyKeys?: string[], removePropertyKeys?: string[]) => Record<string, unknown>[]} */
const produceStateNodeDataArray = produce((draft, parentDataPath, additionalPropertiesErrors, propertyKeys, removePropertyKeys) => {
  for (let i = 0; i < draft.length; i++) {
    if (typeof draft[i] === 'object' && draft[i] !== null && !(draft[i] instanceof File)) {
      draft[i] = cleanNodeData(draft[i], parentDataPath + '/' + i, additionalPropertiesErrors, propertyKeys, removePropertyKeys)
    }
  }
})

/** @type {(draft: Record<string, unknown>, parentDataPath: string, additionalPropertiesErrors?: import('ajv').ErrorObject[], propertyKeys?: string[], removePropertyKeys?: string[]) => Record<string, unknown>} */
const cleanNodeData = produce((draft, parentDataPath, additionalPropertiesErrors, propertyKeys, removePropertyKeys) => {
  // if (propertyKeys && (propertyKeys.length || children?.length)) {
  if (propertyKeys) {
    for (const key of Object.keys(draft)) {
      if (!propertyKeys.includes(key)) delete draft[key]
    }
  }
  if (removePropertyKeys) {
    for (const key of removePropertyKeys) {
      delete draft[key]
    }
  }

  if (additionalPropertiesErrors?.length) {
    for (const error of additionalPropertiesErrors) {
      if (error.instancePath !== parentDataPath) continue
      if (error.keyword === 'additionalProperties') {
        delete draft[error.params.additionalProperty]
      }
      if (error.keyword === 'unevaluatedProperties') {
        delete draft[error.params.unevaluatedProperty]
      }
    }
  }

  for (const key of Object.keys(draft)) {
    if (draft[key] === undefined) delete draft[key]
  }
})

/** @type {(draft: Record<string, unknown>, parentDataPath: string, hydratedChild: import('../index.js').StateNode, childrenSkeletons: import('../index.js').SkeletonNode[] | undefined) => Record<string, unknown>} */
const produceHydratedStateNodeData = produce((draft, parentDataPath, hydratedChild, childrenSkeletons) => {
  if (hydratedChild.dataPath === parentDataPath) {
    if (hydratedChild.data === undefined || hydratedChild.data === null) return
    if (childrenSkeletons && childrenSkeletons.length > 1) {
      for (const key of Object.keys(hydratedChild.data)) {
        if (!hydratedChild.skeleton.propertyKeys.includes(key)) continue
        if (!hydratedChild.skeleton.propertyKeys.includes(key) && childrenSkeletons.some(s => s !== hydratedChild.skeleton && s.propertyKeys.includes(key))) continue
        draft[key] = /** @type {any} */(hydratedChild.data)[key]
      }
    } else {
      Object.assign(draft, hydratedChild.data)
    }
    for (const key of hydratedChild.skeleton.propertyKeys) {
      if (/** @type {any} */(hydratedChild.data)[key] === undefined) {
        delete draft[key]
      }
    }
  } else {
    if (hydratedChild.data === undefined) delete draft[hydratedChild.key]
    else draft[hydratedChild.key] = hydratedChild.data
  }
})

/** @type {(draft: Record<string, unknown>, parentData: Record<string, unknown>, propertyKeys: string[], patterns: string[]) => Record<string, unknown>} */
const producePatternPropertiesData = produce((draft, parentData, propertyKeys, patterns) => {
  for (const key of Object.keys(parentData)) {
    if (propertyKeys.includes(key)) continue
    if (!patterns.some(p => !!key.match(getRegexp(p)))) continue
    draft[key] = parentData[key]
  }
  for (const key of Object.keys(draft)) {
    if (!(key in parentData)) delete draft[key]
  }
})

/** @type {(draft: import('./types.js').StateNodeOptions, parentNodeOptions: import('./types.js').StateNodeOptions, nodeOptions: Partial<import('./types.js').StateNodeOptions> | undefined) => import('./types.js').StateNodeOptions} */
const produceNodeOptions = produce((draft, parentNodeOptions, nodeOptions = {}) => {
  for (const key in parentNodeOptions) {
    draft[key] = nodeOptions[key] ?? parentNodeOptions[key]
  }
  for (const key in nodeOptions) {
    draft[key] = nodeOptions[key]
  }
  for (const key in draft) {
    if (!(key in parentNodeOptions) && !(key in nodeOptions)) {
      delete draft[key]
    }
  }
})

/** @type {(draft: import('./types.js').StateNodeOptions) => import('./types.js').StateNodeOptions} */
const produceReadonlyArrayItemOptions = produce((draft) => {
  draft.readOnly = true
  draft.summary = true
})

/**
 * the title of a property of the node's data, looked for in its own properties and in the
 * children that share its data (allOf, then/else…)
 * @param {import('../index.js').CompiledLayout} compiledLayout
 * @param {import('../index.js').SkeletonNode} skeleton
 * @param {string} propertyKey
 * @param {Set<string>} [seen]
 * @returns {string | undefined}
 */
const propertyTitle = (compiledLayout, skeleton, propertyKey, seen = new Set()) => {
  for (const childPointer of skeleton.children ?? []) {
    const child = compiledLayout.skeletonNodes[childPointer]
    if (!child || seen.has(childPointer)) continue
    seen.add(childPointer)
    if (child.key === propertyKey) return child.title ?? propertyKey
    if (typeof child.key === 'string' && child.key.startsWith('$')) {
      const title = propertyTitle(compiledLayout, child, propertyKey, seen)
      if (title) return title
    }
  }
  // a property declared in a oneOf branch is the root of a tree of its own
  for (const treePointer of skeleton.childrenTrees ?? []) {
    const tree = compiledLayout.skeletonTrees[treePointer]
    const root = typeof tree === 'object' && compiledLayout.skeletonNodes[tree.root]
    if (!root || seen.has(tree.root)) continue
    seen.add(tree.root)
    const title = propertyTitle(compiledLayout, root, propertyKey, seen)
    if (title) return title
  }
}

/**
 * should be true if one of the nodes, or of their descendants, renders the data at this path
 * @param {import('./types.js').StateNode[] | undefined} nodes
 * @param {string} dataPath
 * @returns {boolean}
 */
const rendersDataPath = (nodes, dataPath) => !!nodes?.some(node => {
  if (node.dataPath === dataPath) return node.layout.comp !== 'none'
  return (dataPath.startsWith(node.dataPath + '/') || node.dataPath === '') && rendersDataPath(node.children, dataPath)
})

/**
 * the message of an error shown on a node: a required error reaches the node of the object
 * when its field is not rendered (left out of the layout, hidden by an if), it names the field
 * @param {import('../index.js').CompiledLayout} compiledLayout
 * @param {import('../index.js').SkeletonNode} skeleton
 * @param {import('./types.js').StateNode[] | undefined} children
 * @param {import('ajv').ErrorObject} error
 * @returns {string | undefined}
 */
const nodeErrorMessage = (compiledLayout, skeleton, children, error) => {
  const message = error.message
  if (!message || error.keyword !== 'errorMessage') return message
  const originalError = error.params?.errors?.[0]
  const missingProperty = originalError?.params?.missingProperty
  if (!missingProperty || originalError.keyword !== 'required' || missingProperty === skeleton.key) return message
  // a field rendered below the node shows the error itself
  if (rendersDataPath(children, `${originalError.instancePath}/${missingProperty}`)) return message
  const template = compiledLayout.messages?.errorWithField ?? '{message}: {field}'
  const field = propertyTitle(compiledLayout, skeleton, missingProperty) ?? missingProperty
  // replacer functions, a string would read $& or $' in the texts as replacement patterns
  return template
    .replace('{message}', () => message)
    .replace('{field}', () => field)
}

/**
 * should match if an error belongs to this exact node
 * @param {import('ajv').ErrorObject} error
 * @param {import('../index.js').SkeletonNode} skeleton
 * @param {string} dataPath
 * @param {string | null} parentDataPath
 * @returns {boolean}
 */
const matchLocalError = (error, skeleton, dataPath, parentDataPath) => {
  const originalError = error.params?.errors?.[0] ?? error
  if (parentDataPath === originalError.instancePath && originalError.params?.missingProperty === skeleton.key) {
    return true
  }
  if (
    originalError.instancePath === dataPath &&
    (originalError.schemaPath === skeleton.pointer || originalError.schemaPath === skeleton.refPointer) &&
    !originalError.params?.missingProperty
  ) {
    return true
  }
  return false
}

/**
 * should match if an error belongs to a child of the current node but the child was not displayed
 * @param {import('../index.js').CompiledLayout} compiledLayout
 * @param {import('ajv').ErrorObject} error
 * @param {import('../index.js').SkeletonNode} skeleton
 * @param {string} dataPath
 * @param {string | null} parentDataPath
 * @returns {boolean}
 */
const matchChildError = (compiledLayout, error, skeleton, dataPath, parentDataPath) => {
  const originalError = error.params?.errors?.[0] ?? error
  if (!originalError.instancePath.startsWith(dataPath)) return false
  if (originalError.schemaPath === skeleton.pointer || originalError.schemaPath.startsWith(skeleton.pointer + '/') || originalError.schemaPath === skeleton.refPointer || originalError.schemaPath.startsWith(skeleton.refPointer + '/')) return true
  if (skeleton.children) {
    for (const c of skeleton.children) {
      const childSkeleton = compiledLayout.skeletonNodes[c]
      if (!childSkeleton) continue
      if (matchPointerError(error, childSkeleton.pointer, childSkeleton.refPointer, dataPath, parentDataPath)) return true
    }
  }
  if (skeleton.childrenTrees) {
    for (const c of skeleton.childrenTrees) {
      const childTree = compiledLayout.skeletonTrees[c]
      if (!childTree) continue
      if (matchPointerError(error, childTree.root, childTree.refPointer, dataPath, parentDataPath)) return true
    }
  }
  return false
}

/**
 * the keys of the properties a layout-only child (composite or slot) renders, at any depth
 * @param {import('@json-layout/vocabulary').Child} child
 * @returns {string[]}
 */
const layoutChildDataKeys = (child) => {
  if (childIsSlotCompObject(child)) return []
  if (childIsCompositeCompObject(child)) return child.children.flatMap(layoutChildDataKeys)
  return [child.key + '']
}

/**
 * should match an error on one of the given properties of the data node
 * @param {import('ajv').ErrorObject} error
 * @param {string[]} keys
 * @param {string} dataPath
 * @returns {boolean}
 */
const matchKeysError = (error, keys, dataPath) => {
  const originalError = error.params?.errors?.[0] ?? error
  return keys.some(key => originalError.instancePath === `${dataPath}/${key}` ||
    originalError.instancePath.startsWith(`${dataPath}/${key}/`) ||
    (originalError.instancePath === dataPath && originalError.params?.missingProperty === key))
}

/**
 * should match any error related to the data node no matter the origin in the schema
 * @param {import('ajv').ErrorObject} error
 * @param {string} dataPath
 * @returns {boolean}
 */
const matchDataPathError = (error, dataPath) => {
  const originalError = error.params?.errors?.[0] ?? error
  return originalError.instancePath.startsWith(dataPath)
}

/**
 * should match if an error raised by validating a child's data alone is the same as an error of the whole data
 * @param {import('ajv').ErrorObject} childError
 * @param {import('ajv').ErrorObject} error
 * @param {string} dataPath the data path of the child
 * @returns {boolean}
 */
const matchSameAdditionalError = (childError, error, dataPath) => {
  return childError.keyword === error.keyword &&
    dataPath + childError.instancePath === error.instancePath &&
    childError.params?.additionalProperty === error.params?.additionalProperty &&
    childError.params?.unevaluatedProperty === error.params?.unevaluatedProperty
}

/**
 * should match if an error belongs to a child of the current node but the child was not displayed
 * @param {import('ajv').ErrorObject} error
 * @param {string} pointer1
 * @param {string} pointer2
 * @param {string} dataPath
 * @param {string | null} parentDataPath
 * @returns {boolean}
 */
const matchPointerError = (error, pointer1, pointer2, dataPath, parentDataPath) => {
  const originalError = error.params?.errors?.[0] ?? error
  if (!originalError.instancePath.startsWith(dataPath)) return false
  if (originalError.schemaPath === pointer1 ||
          originalError.schemaPath.startsWith(pointer1 + '/') ||
          originalError.schemaPath === pointer2 ||
          originalError.schemaPath.startsWith(pointer2 + '/')
  ) return true
  return false
}

/**
 * @param {import('../index.js').CompiledExpression[]} expressions
 * @param {import('@json-layout/vocabulary').Expression} expression
 * @param {any} data
 * @param {import('./types.js').StateNodeOptions} options
 * @param {import('./utils/display.js').Display} display
 * @param {import('@json-layout/vocabulary').BaseCompObject} layout
 * @param {Record<string, import('ajv').ValidateFunction>} validates
 * @param {unknown} rootData
 * @param {import('../compile/types.js').ParentContextExpression | null} parentContext
 * @returns {any}
 */
export function evalExpression (expressions, expression, data, options, display, layout, validates, rootData, parentContext) {
  if (expression.ref === undefined) throw new Error('expression was not compiled : ' + JSON.stringify(expression))
  const compiledExpression = expressions[expression.ref]
  try {
    if (expression.pure) {
      return compiledExpression(data, data, options, options.context, display, layout, options.readOnly, options.summary, validates)
    } else {
      return compiledExpression(data, data, options, options.context, display, layout, options.readOnly, options.summary, validates, rootData, parentContext)
    }
  } catch (err) {
    /** @type {any} */
    const info = { expression, data, context: options.context, display }
    info[expression.dataAlias] = data
    if (!expression.pure) {
      info.rootData = rootData
      info.parent = parentContext
    }
    console.warn('json-layout: failed to evaluate expression', err, info)
    throw new Error('json-layout: failed to evaluate expression')
  }
}

const noneComp = { comp: 'none' }
/**
 * @param {import('@json-layout/vocabulary').NormalizedLayout} normalizedLayout
 * @param {import('@json-layout/vocabulary').Child | null} childDefinition
 * @param {import('./types.js').StateNodeOptions} options
 * @param {import('../index.js').CompiledLayout} compiledLayout
 * @param {import('./utils/display.js').Display} display
 * @param {unknown} data
 * @param {unknown} rootData
 * @param {import('../compile/types.js').ParentContextExpression | null} parentContext
 * @returns {import('@json-layout/vocabulary').BaseCompObject}
 */
const getCompObject = (normalizedLayout, childDefinition, options, compiledLayout, display, data, rootData, parentContext) => {
  if (isSwitchStruct(normalizedLayout)) {
    for (const compObject of normalizedLayout.switch) {
      if (!compObject.if || !!evalExpression(compiledLayout.expressions, compObject.if, data, options, display, compObject, compiledLayout.validates, rootData, parentContext)) {
        return compObject
      }
    }
  } else {
    if (childDefinition?.if && !evalExpression(compiledLayout.expressions, childDefinition.if, data, options, display, normalizedLayout, compiledLayout.validates, rootData, parentContext)) {
      return noneComp
    }
    if (normalizedLayout.if) {
      let visible
      try {
        visible = evalExpression(compiledLayout.expressions, normalizedLayout.if, data, options, display, normalizedLayout, compiledLayout.validates, rootData, parentContext)
      } catch (err) {
        // an "if" that cannot be evaluated (typically a rootData path through an empty
        // array) hides the node, as an unresolvable getItems yields no items
        console.warn(`json-layout: "if" expression threw, treating it as false: ${normalizedLayout.if.expr}`)
        visible = false
      }
      if (!visible) return noneComp
    }
    return normalizedLayout
  }
  return noneComp
}

/**
 *
 * @param {import('./types.js').CreateStateTreeContext} context
 * @param {import('./types.js').StateNodeOptions} parentOptions
 * @param {import('../index.js').CompiledLayout} compiledLayout
 * @param {string | number} key
 * @param {string} fullKey
 * @param {string | null} parentFullKey
 * @param {string} dataPath
 * @param {string | null} parentDataPath
 * @param {import('../index.js').SkeletonNode} skeleton
 * @param {import('@json-layout/vocabulary').Child | null} childDefinition
 * @param {import('./utils/display.js').Display} parentDisplay
 * @param {any} data
 * @param {import('../compile/types.js').ParentContextExpression | null} parentContext
 * @param {import('./types.js').ValidationState} validationState
 * @param {number} titleDepth
 * @param {import('./types.js').StateNode} [reusedNode]
 * @returns {import('./types.js').StateNode}
 */
export function createStateNode (
  context,
  parentOptions,
  compiledLayout,
  key,
  fullKey,
  parentFullKey,
  dataPath,
  parentDataPath,
  skeleton,
  childDefinition,
  parentDisplay,
  data,
  parentContext,
  validationState,
  titleDepth,
  reusedNode
) {
  logStateNode('createStateNode', fullKey)

  // Resolve saved data for this node (needed for cache key and modified computation)
  const nodeSavedData = context.savedData !== undefined ? resolveDataPath(context.savedData, dataPath) : undefined
  let suppressChildModified = false

  /** @type {import('./types.js').StateNodeCacheKey | null} */
  let cacheKey = null

  // NOTE we have to exclude nodes with errors from the cache, because context.errors is unpurely modified
  // TODO: implement a cleaner way to filter context.errors while being able to reuse nodes with errors
  if (skeleton.pure && !reusedNode?.error && !reusedNode?.childError && !parentOptions.noStateCache) {
    const validatedCacheKey = validationState.validatedForm || validationState.validatedChildren.has(fullKey)
    cacheKey = [
      reusedNode,
      parentOptions,
      compiledLayout,
      fullKey,
      context.currentInput !== null && context.currentInput.startsWith(fullKey),
      skeleton,
      childDefinition,
      parentDisplay.width,
      validatedCacheKey,
      context.activatedItems,
      context.initial,
      context.rehydrateErrors?.length ?? 0,
      data,
      titleDepth,
      context.savedData !== undefined ? nodeSavedData : undefined
    ]
    const hasNewErrors = context.errors?.some(e => matchLocalError(e, skeleton, dataPath, parentDataPath))
    if (!hasNewErrors && reusedNode && context.cacheKeys[fullKey] && shallowEqualArray(context.cacheKeys[fullKey], cacheKey)) {
      logStateNode('createStateNode cache hit', fullKey)
      // @ts-ignore
      if (context._debugCache) context._debugCache[fullKey] = (context._debugCache[fullKey] ?? []).concat(['hit'])
      if (reusedNode.layout.comp === 'list' && reusedNode.layout.getItems) {
        logGetItems(fullKey, 'list component node is fully reused from cache, no fetch will be triggered')
      }
      return reusedNode
    } else {
      logStateNode('createStateNode cache miss', fullKey)
      // @ts-ignore
      if (context._debugCache) context._debugCache[fullKey] = (context._debugCache[fullKey] ?? []).concat(['miss'])
    }
  } else {
    logStateNode('createStateNode cache skip', fullKey)
    // @ts-ignore
    if (context._debugCache) context._debugCache[fullKey] = (context._debugCache[fullKey] ?? []).concat(['skip'])
  }

  // a composite or slot child of a layout has no schema of its own, only its parent's pointer
  const layoutOnlyChild = !!childDefinition && (childIsCompositeCompObject(childDefinition) || childIsSlotCompObject(childDefinition))
  const normalizedLayout = layoutOnlyChild
    ? childDefinition
    : compiledLayout.normalizedLayouts[skeleton.pointer]
  const layout = getCompObject(normalizedLayout, childDefinition, parentOptions, compiledLayout, parentDisplay, data, context.rootData, parentContext)
  const [display, cols] = getChildDisplay(parentDisplay, childDefinition?.cols ?? layout.cols)
  const slots = childDefinition?.slots ?? layout.slots

  const options = layout.getOptions
    ? produceNodeOptions(
      reusedNode?.options ?? /** @type {import('./types.js').StateNodeOptions} */({}),
      parentOptions,
      evalExpression(compiledLayout.expressions, layout.getOptions, data, parentOptions, display, layout, compiledLayout.validates, context.rootData, parentContext)
    )
    : parentOptions

  if (context.initial && parentOptions.autofocus && layout.autofocus && layout.comp !== 'none') {
    context.autofocusTarget = fullKey
  }

  let nodeData = data

  if (nodeData === null && !layout.nullable) nodeData = undefined
  const shouldUseDefaultData = layout.getDefaultData && useDefaultData(nodeData, layout, options) && context.currentInput !== fullKey
  if (layout.getConstData) {
    if (!context.rehydrate) {
      nodeData = evalExpression(compiledLayout.expressions, layout.getConstData, nodeData, options, display, layout, compiledLayout.validates, context.rootData, parentContext)
    }
  } else {
    if (shouldUseDefaultData && layout.getDefaultData && !context.rehydrate) {
      const defaultData = evalExpression(compiledLayout.expressions, layout.getDefaultData, nodeData, options, display, layout, compiledLayout.validates, context.rootData, parentContext)
      if (nodeData === undefined || !isDataEmpty(defaultData)) {
        nodeData = defaultData
      }
    }
  }

  /** @type {import('./types.js').StateNode[] | undefined} */
  let children
  if (isCompositeLayout(layout, compiledLayout.components)) {
    const childTitleDepth = (layout.title && titleDepth < 6) ? titleDepth + 1 : titleDepth
    let actualPropertyKeys = skeleton.propertyKeys
    const removePropertyKeys = options.readOnlyPropertiesMode === 'remove' ? skeleton.roPropertyKeys : []
    children = []
    let focusChild = context.autofocusTarget === fullKey
    for (let i = 0; i < layout.children.length; i++) {
      // TODO: make this type casting safe using prior validation
      const objectData = /** @type {Record<string, unknown>} */(nodeData ?? {})

      const childLayout = layout.children[i]
      if (
        ['remove', 'hide'].includes(options.readOnlyPropertiesMode) &&
        skeleton.roPropertyKeys?.includes(/** @type {string} */(childLayout.key))
      ) continue
      let childSkeleton = skeleton
      const childSkeletonKey = skeleton.children?.find(c => compiledLayout.skeletonNodes[c].key === childLayout.key)
      if (childSkeletonKey !== undefined) childSkeleton = compiledLayout.skeletonNodes[childSkeletonKey]
      if (childSkeleton.condition) {
        if (!evalExpression(compiledLayout.expressions, childSkeleton.condition, objectData, parentOptions, display, layout, compiledLayout.validates, context.rootData, parentContext)) {
          if (childLayout.key === '$then' || childLayout.key === '$else') {
            const reverseChildSkeletonKey = skeleton.children?.find(c => compiledLayout.skeletonNodes[c].key === (childLayout.key === '$then' ? '$else' : '$then'))
            const reverseChildSkeleton = reverseChildSkeletonKey !== undefined && compiledLayout.skeletonNodes[reverseChildSkeletonKey]
            if (reverseChildSkeleton) {
              for (const key of childSkeleton.propertyKeys) {
                if (!reverseChildSkeleton.propertyKeys.includes(key)) {
                  removePropertyKeys.push(key)
                }
              }
            }
          }
          continue
        }
      }
      const isSameDataPath = typeof childLayout.key === 'string' && childLayout.key.startsWith('$')
      const childFullKey = `${fullKey}/${childLayout.key}`
      if (focusChild) context.autofocusTarget = childFullKey
      const ogChildData = isSameDataPath ? objectData : objectData[childLayout.key]
      let childData = ogChildData
      if (childLayout.key === '$patternProperties') {
        const childNormalizedLayout = /** @type {import('@json-layout/vocabulary').List} */(compiledLayout.normalizedLayouts[childSkeleton.pointer])
        childData = producePatternPropertiesData(
          /** @type {Record<string, unknown>} */(reusedNode?.children?.find(c => c.key === '$patternProperties')?.data ?? {}),
          /** @type {Record<string, unknown>} */(objectData),
          skeleton.propertyKeys,
          childNormalizedLayout.indexed ?? []
        )
        actualPropertyKeys = actualPropertyKeys.concat(Object.keys(/** @type {any} */(childData)))
      }
      const child = createStateNode(
        context,
        options,
        compiledLayout,
        childLayout.key,
        childFullKey,
        fullKey,
        isSameDataPath ? dataPath : `${dataPath}/${childLayout.key}`,
        dataPath,
        childSkeleton,
        childLayout,
        display,
        childData,
        { parent: parentContext, data: objectData },
        validationState,
        childTitleDepth,
        reusedNode?.children?.find(c => c.fullKey === childFullKey)
      )
      if (child.autofocus || child.autofocusChild !== undefined) focusChild = false
      // the child data was hydrated
      if (child.data !== ogChildData) {
        // WARN: this manner of creating empty object or array based on the type of the child key does not seem very safe
        // can we find a better way to discriminate ? maybe store an extra info on the the skeleton, like "emptyData" ?
        nodeData = produceHydratedStateNodeData(
          nodeData ?? ((typeof child.key === 'number' && key !== '$oneOf') ? [] : {}),
          dataPath,
          child,
          skeleton.children?.map(childSkeletonKey => compiledLayout.skeletonNodes[childSkeletonKey])
        )
      }

      children.push(child)
    }

    const removeAdditional = [true, 'unknown'].includes(options.removeAdditional) || children?.some(c => c.key === '$patternProperties')
    nodeData = cleanNodeData(
      /** @type {Record<string, unknown>} */(nodeData ?? {}),
      dataPath,
      context.additionalPropertiesErrors,
      removeAdditional ? actualPropertyKeys : undefined,
      removePropertyKeys
    )
  }

  if (skeleton.nullable && context.errors) {
    // remove errors related to the management of nullable
    context.errors = context.errors.filter(error => {
      if (!matchDataPathError(error, dataPath)) return true
      if (error.keyword === 'anyOf') return false
      if (error.keyword === 'type' && error.params?.type === 'null') return false
      return true
    })
  }

  if (key === '$oneOf' && skeleton.childrenTrees) {
    // find the oneOf child that was either previously selected
    // or the one matching the specified discriminator
    // or the one that is valid with current data
    let activeChildTreeIndex = /** @type {number | undefined} */(context.activatedItems[fullKey])
    let validChildTreeIndex = -1
    if (
      activeChildTreeIndex !== undefined &&
      skeleton.discriminator !== undefined &&
      !context.explicitActivatedItems.has(fullKey) &&
      data?.[skeleton.discriminator] !== undefined
    ) {
      // an auto-activated branch is only kept as long as the discriminator value in the data still matches it,
      // so that data replaced from outside (main data setter) is re-resolved to the right branch
      const activeTree = skeleton.childrenTrees[activeChildTreeIndex]
      if (activeTree !== undefined && compiledLayout.skeletonTrees[activeTree].discriminatorValue !== data[skeleton.discriminator]) {
        activeChildTreeIndex = undefined
      }
    }
    if (activeChildTreeIndex !== undefined) {
      // already activated, just check if data validates against the active variant
      const activeTree = skeleton.childrenTrees[activeChildTreeIndex]
      if (activeTree !== undefined && compiledLayout.validates[compiledLayout.skeletonTrees[activeTree].refPointer](data)) {
        validChildTreeIndex = activeChildTreeIndex
      } else if (context.reResolveActivatedItems) {
        // data was replaced from outside (main data setter) and does not validate against the active branch,
        // switch to another branch that validates the new data, keep the active branch if none does
        const reResolvedIndex = skeleton.childrenTrees.findIndex((childTree) => compiledLayout.validates[compiledLayout.skeletonTrees[childTree].refPointer](data))
        if (reResolvedIndex !== -1) {
          activeChildTreeIndex = reResolvedIndex
          validChildTreeIndex = reResolvedIndex
        }
      }
    } else {
      // try discriminator-based resolution first (cheap string comparison)
      if (skeleton.discriminator !== undefined && data?.[skeleton.discriminator] !== undefined) {
        activeChildTreeIndex = skeleton.childrenTrees?.findIndex((childTree) => data[/** @type {string} */(skeleton.discriminator)] === compiledLayout.skeletonTrees[childTree].discriminatorValue)
      }
      // fall back to full schema validation if discriminator didn't match
      if (activeChildTreeIndex === undefined || activeChildTreeIndex === -1) {
        activeChildTreeIndex = skeleton.childrenTrees?.findIndex((childTree) => compiledLayout.validates[compiledLayout.skeletonTrees[childTree].refPointer](data))
        validChildTreeIndex = activeChildTreeIndex
      } else {
        // discriminator matched, validate just that variant
        const matchedTree = skeleton.childrenTrees[activeChildTreeIndex]
        if (compiledLayout.validates[compiledLayout.skeletonTrees[matchedTree].refPointer](data)) {
          validChildTreeIndex = activeChildTreeIndex
        }
      }
    }

    if (activeChildTreeIndex !== -1) {
      const activeChildTree = compiledLayout.skeletonTrees[skeleton.childrenTrees[activeChildTreeIndex]]
      const activeChildNode = compiledLayout.skeletonNodes[activeChildTree.root]
      // record the auto-activated branch, also when it changed compared to a stale previously activated branch
      if (context.activatedItems[fullKey] !== activeChildTreeIndex) context.autoActivatedItems[fullKey] = activeChildTreeIndex
      context.errors = context.errors?.filter(error => {
        // if an item was selected, remove the oneOf error
        if (matchLocalError(error, skeleton, dataPath, parentDataPath)) {
          return false
        }
        // also remove the errors from other children of the oneOf
        if (matchChildError(compiledLayout, error, skeleton, dataPath, parentDataPath) && !matchPointerError(error, activeChildNode.pointer, activeChildNode.refPointer, dataPath, parentDataPath)) {
          return false
        }
        return true
      })

      if (context.additionalPropertiesErrors?.length) {
        // while the active child is invalid, the errors it raises itself cannot always be told by their schema path:
        // a shared definition (a $ref) does not point inside the child, as a nested object's after a switch of option
        /** @type {import('ajv').ErrorObject[] | undefined} */
        let activeChildErrors
        if (validChildTreeIndex === -1) {
          const validateActiveChild = compiledLayout.validates[activeChildTree.refPointer]
          validateActiveChild(data)
          activeChildErrors = validateActiveChild.errors ?? []
        }
        // exclude the additional properties errors from the other children
        context.additionalPropertiesErrors = context.additionalPropertiesErrors?.filter(error => {
          // keep errors from other parts of the data
          if (!matchDataPathError(error, dataPath)) return true
          // keep errors from the active child's schema
          if (matchPointerError(error, activeChildNode.pointer, activeChildNode.refPointer, dataPath, parentDataPath)) return true
          // keep the errors the active child raises on its own, before the schema path test below: in a recursive
          // definition (a block nesting blocks) an error deeper in the active child's data can point at the schema
          // of another child, the nested object being described by that same definition
          if (activeChildErrors?.some(childError => matchSameAdditionalError(childError, error, dataPath))) return true
          // remove errors from other children
          if (matchChildError(compiledLayout, error, skeleton, dataPath, parentDataPath) && !matchPointerError(error, activeChildNode.pointer, activeChildNode.refPointer, dataPath, parentDataPath)) return false
          // ignore unevaluatedProperties errors from higher level that can be triggered because the active element is not yet valid
          // TODO: should the last check include comparing with activeChildNode.propertyKeys ?
          // the errors the active child raises on its own were kept above, not those of a higher level
          if (activeChildErrors) return false
          return true
        })
      }

      const activeChildKey = `${fullKey}/${activeChildTreeIndex}`
      if (context.autofocusTarget === fullKey) context.autofocusTarget = activeChildKey

      const savedDataBackup = context.savedData
      if (context.savedData !== undefined && isNodeModified(nodeSavedData, nodeData)) {
        suppressChildModified = true
        context.savedData = undefined
      }
      try {
        const child = createStateNode(
          context,
          options,
          compiledLayout,
          activeChildTreeIndex,
          activeChildKey,
          fullKey,
          dataPath,
          dataPath,
          activeChildNode,
          null,
          display,
          nodeData,
          { parent: parentContext, data: nodeData },
          validationState,
          titleDepth,
          reusedNode?.children?.[0]
        )
        // the oneOf was hydrated
        if (child.data !== nodeData) {
          // nodeData = produceHydratedStateNodeData(nodeData, dataPath, child, skeleton.children?.map(childSkeletonKey => compiledLayout.skeletonNodes[childSkeletonKey]))
          nodeData = child.data
        }
        children = [child]
      } finally {
        context.savedData = savedDataBackup
      }
    }
  }

  if (isListLayout(layout)) {
    if (layout.indexed) {
      const objectData = /** @type {Record<string, unknown>} */(nodeData ?? [])
      const listItemOptions = layout.listEditMode === 'inline' ? options : produceReadonlyArrayItemOptions(options)
      children = []
      let focusChild = context.autofocusTarget === fullKey
      const childrenKeys = Object.keys(objectData)
      for (const childKey of childrenKeys) {
        let valueChildSkeleton = /** @type {import('../index.js').SkeletonNode | null} */ null
        if (skeleton?.childrenTrees?.length === 1) {
          valueChildSkeleton = compiledLayout.skeletonNodes[compiledLayout.skeletonTrees[skeleton?.childrenTrees[0]]?.root]
        } else {
          for (let p = 0; p < layout.indexed.length; p++) {
            const pattern = layout.indexed[p]
            const childTreeKey = skeleton?.childrenTrees?.[p]
            if (!childTreeKey) throw new Error(`missing skeleton tree for pattern ${pattern}`)
            if (childKey.match(getRegexp(pattern))) {
              valueChildSkeleton = compiledLayout.skeletonNodes[compiledLayout.skeletonTrees[childTreeKey]?.root]
            }
          }
        }
        if (valueChildSkeleton) {
          const childFullKey = `${fullKey}/${childKey}`
          if (focusChild) context.autofocusTarget = childFullKey
          const valueChildData = objectData[childKey]
          const valueChild = createStateNode(
            context,
            (layout.listEditMode === 'inline-single' && context.activatedItems[fullKey] === childKey) ? options : listItemOptions,
            compiledLayout,
            childKey,
            childFullKey,
            fullKey,
            `${dataPath}/${childKey}`,
            dataPath,
            valueChildSkeleton,
            null,
            display,
            valueChildData,
            { parent: parentContext, data: objectData },
            validationState,
            titleDepth,
            reusedNode?.children?.find(c => c.key === childKey)
          )
          if (valueChild.autofocus || valueChild.autofocusChild !== undefined) focusChild = false
          children.push(valueChild)

          if (valueChild.data !== valueChildData) {
            // WARN: this manner of creating empty object or array based on the type of the child key does not seem very safe
            // can we find a better way to discriminate ? maybe store an extra info on the the skeleton, like "emptyData" ?
            nodeData = produceHydratedStateNodeData(
              nodeData ?? {},
              dataPath,
              valueChild,
              skeleton.children?.map(childSkeletonKey => compiledLayout.skeletonNodes[childSkeletonKey])
            )
          }
        }
      }
    } else {
      const arrayData = /** @type {unknown[]} */(nodeData ?? [])
      const childSkeleton = /** @type {import('../index.js').SkeletonNode} */(skeleton?.childrenTrees?.[0] && compiledLayout.skeletonNodes[compiledLayout.skeletonTrees[skeleton?.childrenTrees?.[0]]?.root])
      const listItemOptions = layout.listEditMode === 'inline' ? options : produceReadonlyArrayItemOptions(options)
      children = []
      let focusChild = context.autofocusTarget === fullKey
      // For arrays: check if saved data differs, suppress child modified tracking if so
      const savedDataBackup = context.savedData
      if (context.savedData !== undefined && isNodeModified(nodeSavedData, nodeData)) {
        suppressChildModified = true
        context.savedData = undefined
      }
      try {
        for (let i = 0; i < arrayData.length; i++) {
          const itemData = arrayData[i]
          const childFullKey = `${fullKey}/${i}`
          if (focusChild) context.autofocusTarget = childFullKey
          const child = createStateNode(
            context,
            (layout.listEditMode === 'inline-single' && context.activatedItems[fullKey] === i) ? options : listItemOptions,
            compiledLayout,
            i,
            childFullKey,
            fullKey,
            `${dataPath}/${i}`,
            dataPath,
            childSkeleton,
            null,
            display,
            itemData,
            { parent: parentContext, data: arrayData },
            validationState,
            titleDepth,
            reusedNode?.children?.[i]
          )
          if (child.autofocus || child.autofocusChild !== undefined) focusChild = false
          children.push(child)
        }

        // duplicate active child at the end of the list in case of dialog/menu edition
        // not when the list no longer has that item (the data was replaced by a shorter
        // array): its node would fill the item's defaults and put it back in the data
        const activeIndex = context.activatedItems[fullKey]
        if (typeof activeIndex === 'number' && activeIndex < arrayData.length && (layout.listEditMode === 'menu' || layout.listEditMode === 'dialog')) {
          const i = /** @type {number} */(context.activatedItems[fullKey])
          const activeChild = createStateNode(
            context,
            options,
            compiledLayout,
            i,
            `${fullKey}/${i}`,
            fullKey,
            `${dataPath}/${i}`,
            dataPath,
            childSkeleton,
            null,
            new Display(layout.listEditMode === 'menu' ? options.listMenuWidth : options.listDialogWidth),
            arrayData[i],
            { parent: parentContext, data: arrayData },
            validationState,
            titleDepth,
            reusedNode?.children?.[i]
          )
          children.push(activeChild)
        }
      } finally {
        context.savedData = savedDataBackup
      }
    }
  }

  let error = context.errors?.find(e => matchLocalError(e, skeleton, dataPath, parentDataPath))

  // a layout-only child hidden by its "if" gets the none comp, but it shares its parent's pointer:
  // it must only match the errors of the properties it contains, not those of the whole parent schema
  const hiddenLayoutKeys = layoutOnlyChild && layout.comp === 'none' ? layoutChildDataKeys(/** @type {import('@json-layout/vocabulary').Child} */(childDefinition)) : null
  /** @param {import('ajv').ErrorObject} e */
  const matchNodeChildError = (e) => matchChildError(compiledLayout, e, skeleton, dataPath, parentDataPath) &&
    (!hiddenLayoutKeys || matchKeysError(e, hiddenLayoutKeys, dataPath))

  // findLast in following lines is important because we want to keep the error of the highest child (deepest errors are listed first)
  if (!error && !isCompositeLayout(layout, compiledLayout.components) && layout.comp !== 'slot') {
    error = context.errors?.findLast(matchNodeChildError)
  }
  // a list item summary may render only some children, the item still reports the errors of the others
  if (!error && options.summary && !layoutOnlyChild && isCompositeLayout(layout, compiledLayout.components) && layout.comp !== 'none') {
    error = context.errors?.findLast(matchNodeChildError)
  }
  if (!error && context.rehydrate && context.rehydrateErrors) {
    error = context.rehydrateErrors?.findLast(matchNodeChildError)
  }

  // capture errors so that they are not repeated in parent nodes
  if (layout.comp !== 'none') {
    if (error) {
      logValidation(`${fullKey} capture validation error on node`, error)
      context.errors = context.errors?.filter(e => error !== e)
      if (!isCompositeLayout(layout, compiledLayout.components) && layout.comp !== 'slot') {
        context.errors = context.errors?.filter(e => !matchChildError(compiledLayout, e, skeleton, dataPath, parentDataPath))
      }
      if (context.rehydrate && context.rehydrateErrors) {
        context.rehydrateErrors = context.rehydrateErrors?.filter(e => !matchChildError(compiledLayout, e, skeleton, dataPath, parentDataPath))
      }
    }
  }

  if (!layout.getConstData) {
    if (typeof children?.[0]?.key === 'number' && layout.comp !== 'one-of-select' && !layout.indexed) {
      // case of an array of children nodes
      nodeData = produceStateNodeDataChildrenArray(
      /** @type {unknown[]} */(nodeData ?? []),
        children
      )
    } else if (Array.isArray(nodeData) && isItemsLayout(layout, compiledLayout.components)) {
      // case of a multi-valued select of objects
      const itemsSkeletonTree = skeleton.childrenTrees?.[0] && compiledLayout.skeletonTrees[skeleton.childrenTrees?.[0]]
      const itemsSkeletonNode = (itemsSkeletonTree && compiledLayout.skeletonNodes[itemsSkeletonTree.root]) || null
      nodeData = produceStateNodeDataArray(
        /** @type {Record<string, unknown>[]} */(nodeData ?? []),
        dataPath,
        context.additionalPropertiesErrors,
        itemsSkeletonNode?.propertyKeys.length ? itemsSkeletonNode?.propertyKeys : undefined,
        options.readOnlyPropertiesMode === 'remove' ? itemsSkeletonNode?.roPropertyKeys : undefined
      )
    } else if (typeof nodeData === 'object' && !(nodeData instanceof File) && isItemsLayout(layout, compiledLayout.components)) {
      // case of a select of objects
      nodeData = cleanNodeData(
        /** @type {Record<string, unknown>} */(nodeData ?? {}),
        dataPath,
        context.additionalPropertiesErrors,
        skeleton?.propertyKeys.length ? skeleton?.propertyKeys : undefined,
        options.readOnlyPropertiesMode === 'remove' ? skeleton?.roPropertyKeys : undefined
      )
    }

    // the producer is not perfect, sometimes data is considered mutated but it is actually the same
    // we double check here to avoid unnecessary re-renders
    if (nodeData !== data) {
      if (Array.isArray(data) && Array.isArray(nodeData)) nodeData = shallowProduceArray(data, nodeData)
      // @ts-ignore
      else if (typeof data === 'object' && typeof nodeData === 'object') nodeData = shallowProduceObject(data, nodeData)
    }

    if (!(shouldUseDefaultData) && isDataEmpty(nodeData)) {
      if (layout.nullable) {
        // if a property is nullable empty values are converted to null
        // except for undefined if we need to distinguish between empty and missing data
        if (options.defaultOn !== 'missing' || nodeData !== undefined) {
          nodeData = null
        }
      } else if (options.defaultOn !== 'missing') {
        // remove empty data, except if we need to distinguish between empty and missing data
        nodeData = undefined
      }
    }
  }

  const validated = validationState.validatedForm ||
    validationState.validatedChildren.has(fullKey) ||
    (validationState.initialized === false && options.initialValidation === 'always') ||
    (validationState.initialized === false && options.initialValidation === 'withData' && !isDataEmpty(nodeData))

  let props
  if (layout.getProps) {
    props = evalExpression(compiledLayout.expressions, layout.getProps, nodeData, options, display, layout, compiledLayout.validates, context.rootData, parentContext)
  }

  /** @type {any} */
  let itemsCacheKey
  if (isItemsLayout(layout, compiledLayout.components)) {
    // prefetch items or preresolve url and store a key whose changes can be monitored to re-trigger actual fetch
    if (layout.items) itemsCacheKey = layout.items
    else if (layout.getItems?.immutable && reusedNode?.itemsCacheKey) itemsCacheKey = reusedNode.itemsCacheKey
    else if (layout.getItems && isGetItemsExpression(layout.getItems)) {
      if (layout.getItems.immutable && reusedNode?.itemsCacheKey) {
        itemsCacheKey = reusedNode.itemsCacheKey
      } else {
        try {
          itemsCacheKey = evalExpression(compiledLayout.expressions, layout.getItems, nodeData, options, display, layout, compiledLayout.validates, context.rootData, parentContext)
        } catch (err) {
          itemsCacheKey = null
        }
      }
    } else if (layout.getItems && isGetItemsFetch(layout.getItems)) {
      try {
        const urlExprResult = evalExpression(compiledLayout.expressions, layout.getItems.url, null, options, display, layout, compiledLayout.validates, context.rootData, parentContext)
        const url = pathURL(urlExprResult, options.fetchBaseURL)
        if (layout.getItems.searchParams) {
          for (const [key, expr] of Object.entries(layout.getItems.searchParams)) {
            let val
            try {
              val = evalExpression(compiledLayout.expressions, expr, null, options, display, layout, compiledLayout.validates, context.rootData, parentContext)
              if (val) url.searchParams.set(key, val)
            } catch (err) {
              // nothing to o
            }
          }
        }
        if (layout.getItems.headers) {
          for (const [key, expr] of Object.entries(layout.getItems.headers)) {
            let val
            try {
              val = evalExpression(compiledLayout.expressions, expr, null, options, display, layout, compiledLayout.validates, context.rootData, parentContext)
              if (val) url.searchParams.set('__jl__header__' + key, val)
            } catch (err) {
              // nothing to o
            }
          }
        }
        itemsCacheKey = url.href
      } catch (err) {
        console.warn('failed to process URL for getItems', err)
        itemsCacheKey = null
      }
    }
  }

  const autofocus = isFocusableLayout(layout, compiledLayout.components) && !options.readOnly && !options.summary && context.autofocusTarget === fullKey
  const shouldLoadData = layout.comp === 'list' && !layout.indexed && itemsCacheKey && reusedNode?.itemsCacheKey !== itemsCacheKey
  if (shouldLoadData) {
    logGetItems(fullKey, 'list component with getItems expression registered for fetch', itemsCacheKey)
  } else if (layout.comp === 'list' && itemsCacheKey) {
    logGetItems(fullKey, 'list component with unchanged getItems cache key, no fetch will be triggered', itemsCacheKey)
  }

  // Compute modified flags
  /** @type {boolean | undefined} */
  let modified
  /** @type {boolean | undefined} */
  let childModified
  if (context.savedData !== undefined) {
    if (suppressChildModified) {
      // Array or oneOf that differs from saved — mark as modified, children were not individually compared
      modified = true
      childModified = true
    } else if (children) {
      // Composite node (including equal arrays/oneOf): aggregate from children
      modified = false
      childModified = children.some(c => c.modified || c.childModified) || false
    } else {
      // Leaf node: compare directly
      modified = isNodeModified(nodeSavedData, nodeData)
    }
  }

  const node = produceStateNode(
    reusedNode ?? /** @type {import('./types.js').StateNode} */({}),
    key,
    fullKey,
    parentFullKey,
    dataPath,
    parentDataPath,
    skeleton,
    layout,
    display.width,
    cols,
    nodeData,
    error && nodeErrorMessage(compiledLayout, skeleton, children, error),
    validated,
    options,
    titleDepth,
    autofocus,
    shouldLoadData,
    props,
    slots,
    itemsCacheKey,
    children && shallowProduceArray(reusedNode?.children, children),
    modified,
    childModified
  )

  if (cacheKey) {
    cacheKey[0] = node
    context.cacheKeys[fullKey] = cacheKey
  }

  if (shouldLoadData) context.getItemsDataRequests.push(node)

  return node
}

/** @type {(draft: any, node: import('./types.js').StateNode, data: unknown) => any} */
export const producePatchedData = produce((draft, node, data) => {
  if (node.dataPath === node.parentDataPath) {
    Object.assign(draft, data)

    // remove properties that previously came from this merged child and were removed
    if (node.data && typeof data === 'object' && data !== null) {
      for (const key of Object.keys(node.data)) {
        if (!(key in data)) {
          delete draft[key]
        }
      }
    }
  } else {
    draft[node.key] = data
  }
})

/**
 * Merge a fresh getItems result into the list's current data.
 *
 * For every item in newItems, matched by key against existingItems:
 * - matching key: the existing data entry is preserved (local edits win,
 * the new item.value is discarded);
 * - new key: the new item.value is used;
 * - existing keys absent from newItems: dropped.
 *
 * When preserveOrder is true (used when listActions includes 'sort'):
 * - the user's current order is kept for items that are still present;
 * - items new in newItems are appended at the end, in newItems order;
 * - items dropped from newItems are still removed.
 *
 * When preserveOrder is false (default), the order from newItems is used.
 *
 * When replaceData is true (used when items are not editable locally — i.e.
 * listActions does not include 'edit' and listEditMode is not 'inline'):
 * - on a matching key, the new item.value replaces the existing data
 * entry (server is the source of truth for non-editable items).
 *
 * When replaceData is false (default), local data is preserved on match.
 * @type {(existingData: any[], existingItems: import('@json-layout/vocabulary').SelectItems, newItems: import('@json-layout/vocabulary').SelectItems, preserveOrder?: boolean, replaceData?: boolean) => any}
 */
export const produceListData = (existingData, existingItems, newItems, preserveOrder = false, replaceData = false) => {
  if (preserveOrder) {
    const newKeys = new Set(newItems.map(i => i.key))
    const existingKeys = new Set(existingItems.map(i => i.key))
    const data = []
    for (let i = 0; i < existingItems.length; i++) {
      if (newKeys.has(existingItems[i].key)) {
        if (replaceData) {
          data.push(newItems.find(n => n.key === existingItems[i].key)?.value)
        } else {
          data.push(existingData[i])
        }
      }
    }
    for (const item of newItems) {
      if (!existingKeys.has(item.key)) data.push(item.value)
    }
    return shallowProduceArray(existingData, data)
  }
  if (replaceData) {
    return shallowProduceArray(existingData, newItems.map(i => i.value))
  }
  const data = []
  for (const item of newItems) {
    const existingItem = existingItems.find(i => i.key === item.key)
    if (existingItem) {
      data.push(existingData[existingItems.indexOf(existingItem)])
    } else {
      data.push(item.value)
    }
  }
  return shallowProduceArray(existingData, data)
}
