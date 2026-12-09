/**
 * @file editArray tool
 */

import { collectScopedErrors } from '../errors.js'
import { projectNodeToMarkdown, holdsListOfValues, abbreviateValue } from '../project.js'
import { projectListItems, describeListItem } from '../outline.js'
import { coerceForNode } from '../coerce.js'
import { resolveNodeSchema } from '../schema.js'
import { resolveNode, resolveNodeForEdit, nodeNotFoundError, assertNoStructuralKey, assertItemGuard, enclosingItemPath, ITEM_GUARD_DESCRIPTION } from '../resolve.js'
import { collectDataPaths, findOrphanPaths } from './set-data.js'
import { fillGeneratedKeys, valueAt } from '../generated-defaults.js'

export const inputSchema = {
  type: 'object',
  properties: {
    path: {
      type: 'string',
      description: 'Node path as returned by describeState (e.g. "/address/city"). Must be an array field: a list, or a field holding several values.'
    },
    action: {
      type: 'string',
      enum: ['add', 'remove', 'move'],
      description: '"add" to insert an item, "remove" to delete one, "move" to put an item at another place in the list'
    },
    index: {
      type: 'number',
      description: 'Index to insert at (for add, defaults to end) or remove from (for remove, defaults to last)'
    },
    from: {
      type: 'number',
      description: 'Index of the item to move (move only, required)'
    },
    to: {
      type: 'number',
      description: 'Index the item should have afterwards (move only, required)'
    },
    item: {
      type: 'object',
      description: `${ITEM_GUARD_DESCRIPTION} For remove and move it checks the item removed or moved; for add, the list item the array is in, if any.`,
      'x-checked': { against: 'path', field: '' }
    },
    value: {
      description: 'Value for the new item (for add action). For an item that is a choice between options, choose its option by the discriminator value describeState lists for it, e.g. { "type": "..." }: "$oneOf" is a path segment, not a data key. Or omit the value and choose the option afterwards with setFieldValue on the item\'s $oneOf.'
    }
  },
  required: ['path', 'action']
}

/**
 * @param {string} dataTitle
 * @returns {string}
 */
export function getDescription (dataTitle) {
  return `Add, remove or move items in an array field of "${dataTitle}". Use describeState to see current array contents. When adding an item it is activated for edition and its children fields are returned, they can then be filled with setFieldValue. The returned errors are scoped to this array. Moving an item keeps its data, so reorder with move rather than adding and removing.`
}

/**
 * An item that is a choice between options, added with a value whose discriminator names none
 * of them, is refused rather than added in error: judged portal runs added menu rows as
 * { type: 'free' } and { type: 'free-page' }, which left an incomplete form until the option
 * was chosen in another call.
 * @param {import('../../state/index.js').StatefulLayout} statefulLayout
 * @param {import('../../state/types.js').StateNode} listNode
 * @param {unknown} value
 */
function assertKnownVariant (statefulLayout, listNode, value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const compiled = statefulLayout.compiledLayout
  const itemTree = listNode.skeleton.childrenTrees?.[0]
  const itemRoot = itemTree ? compiled.skeletonNodes[compiled.skeletonTrees[itemTree].root] : undefined
  if (!itemRoot) return
  const choice = [itemRoot, ...(itemRoot.children ?? []).map(c => compiled.skeletonNodes[c])]
    .find(n => n?.key === '$oneOf' && n.discriminator !== undefined) ?? (itemRoot.discriminator !== undefined ? itemRoot : undefined)
  if (!choice?.childrenTrees || choice.discriminator === undefined) return
  const discriminator = choice.discriminator
  const given = /** @type {Record<string, unknown>} */(value)[discriminator]
  if (given === undefined) return
  const known = choice.childrenTrees.map(t => compiled.skeletonTrees[t].discriminatorValue).filter(v => v !== undefined)
  if (!known.length || known.some(v => v === given)) return
  throw new Error(`"${discriminator}" ${JSON.stringify(given)} is none of the options of this item: ${known.map(v => JSON.stringify(v)).join(', ')}. Give one of them, or add the item without a value and choose its option with setFieldValue on its $oneOf.`)
}

/**
 * @param {import('../../state/index.js').StatefulLayout} statefulLayout
 * @param {{ path: string, action: 'add'|'remove'|'move', index?: number, from?: number, to?: number, value?: unknown, item?: unknown }} args
 * @param {import('../variants-memo.js').VariantsMemo} [variantsMemo] - a new item of a
 * recursive schema carries the same union as the item that contains it; the memo keeps the
 * response from printing it again
 * @returns {{ valid: boolean, itemCount: number, index: number, moved?: 'same', itemMarkdown?: string, removed?: string, items?: string[], errors: Array<{path: string, message: string}>, otherErrors: number, elsewhere?: Array<{path: string, message: string}>, coerced?: string[], generated?: string[], unknownPaths?: string[], droppedPaths?: string[] }}
 */
export function execute (statefulLayout, args, variantsMemo) {
  const node = resolveNodeForEdit(statefulLayout, args.path)
  if (!node) {
    throw nodeNotFoundError(statefulLayout, args.path)
  }

  // a select holding several values is an array too, of values with no form of their own
  const listOfValues = holdsListOfValues(node, statefulLayout)
  if (node.layout.comp !== 'list' && !listOfValues) {
    throw new Error(`node at path "${args.path}" is not an array (type: ${node.layout.comp}): editArray edits lists and fields holding several values, give this one its value with setFieldValue`)
  }

  const currentData = Array.isArray(node.data) ? [...node.data] : []
  // input() drops the activation when the array shrinks, so it has to be read before
  const activatedBefore = statefulLayout.activatedItems[node.fullKey]
  let index
  /** @type {string[]|undefined} */
  let coerced
  /** @type {string|undefined} */
  let removed

  if (args.action === 'add') {
    // a list of forms starts an item empty and fills it, a list of values has no item to fill
    if (listOfValues && args.value === undefined) {
      throw new Error(`${args.path} holds a list of values, and an add with no "value" would store an empty one; nothing was written. Pick a value with getFieldSuggestions then setFieldValue with its suggestionIndex (each pick is added to the list), or give the value to add as "value"`)
    }
    assertNoStructuralKey(args.value, 'value')
    assertKnownVariant(statefulLayout, node, args.value)
    if (args.item !== undefined) {
      const itemPath = enclosingItemPath(statefulLayout.data, node.dataPath)
      if (itemPath === undefined) throw new Error(`"item" checks the list item a write applies to, and ${args.path} is in no list item; nothing was written`)
      assertItemGuard(statefulLayout.data, itemPath, args.item)
    }
    index = args.index !== undefined ? args.index : currentData.length
    // splice() would silently clamp an out of bounds index, but the reported index and the
    // item activated below would then designate an item that does not exist
    if (!Number.isInteger(index) || index < 0 || index > currentData.length) {
      throw new Error(`index ${index} out of bounds (array length: ${currentData.length}, an item can be added at 0 to ${currentData.length})`)
    }
    // a scalar item only: the fields of an object item are not hydrated before it is added
    let item = args.value
    const itemSchema = /** @type {any} */(resolveNodeSchema(node, statefulLayout))?.items
    if (item !== undefined && itemSchema && !(item && typeof item === 'object')) {
      const result = coerceForNode(node, item, itemSchema)
      item = result.value
      if (result.coerced) coerced = [`${args.path}/${index} ${result.coerced}`]
    }
    currentData.splice(index, 0, item)
  } else if (args.action === 'remove') {
    if (currentData.length === 0) {
      throw new Error('cannot remove from an empty array')
    }
    index = args.index !== undefined ? args.index : currentData.length - 1
    if (!Number.isInteger(index) || index < 0 || index >= currentData.length) {
      throw new Error(`index ${index} out of bounds (array length: ${currentData.length})`)
    }
    // named before it goes: what the item held, for the agent to check it was the right one
    assertItemGuard(statefulLayout.data, `${node.dataPath}/${index}`, args.item)
    removed = listOfValues ? describeValue(statefulLayout, node, currentData[index]) : describeListItem(node, index)
    currentData.splice(index, 1)
  } else if (args.action === 'move') {
    const last = currentData.length - 1
    if (args.from === undefined || args.to === undefined) {
      throw new Error(`"from" and "to" are required to move an item${last >= 0 ? ` (indexes 0 to ${last})` : ' (the array is empty)'}`)
    }
    for (const given of [args.from, args.to]) {
      if (!Number.isInteger(given) || given < 0 || given > last) {
        throw new Error(`index ${given} out of bounds (array length: ${currentData.length}${last >= 0 ? `, items are at 0 to ${last}` : ''})`)
      }
    }
    assertItemGuard(statefulLayout.data, `${node.dataPath}/${args.from}`, args.item)
    index = args.to
    if (args.from === args.to) return unchangedMove(statefulLayout, node, args.path, currentData.length, index)
    const [item] = currentData.splice(args.from, 1)
    currentData.splice(args.to, 0, item)
  } else {
    throw new Error(`unknown action: ${args.action}. Use "add", "remove" or "move".`)
  }

  statefulLayout.input(node, currentData)
  if (listOfValues) return valuesResult(statefulLayout, node, args.path, currentData, index, coerced, removed)

  // an item added whole gets the keys the form generates for a new one (a uuid): its own
  // default data is not applied to an item that is not empty. Before the activation below,
  // which a second input of the list would drop.
  /** @type {string[]|undefined} */
  let generated
  if (args.action === 'add') {
    const listNode = resolveNode(statefulLayout.stateTree.root, args.path)
    const filled = listNode && fillGeneratedKeys(statefulLayout, undefined, listNode, (item) => item.parentFullKey === listNode.fullKey && item.key === index)
    if (listNode && filled?.filled.length) {
      statefulLayout.input(listNode, valueAt(filled.data, listNode.dataPath))
      generated = filled.filled
    }
  }

  // the list components only hydrate the editable children of an item when it is activated,
  // the same activation is applied here so that the agent can fill the new item
  const listEditMode = /** @type {Record<string, unknown>} */(node.layout).listEditMode
  const listNodeAfterInput = resolveNode(statefulLayout.stateTree.root, args.path)
  if (listNodeAfterInput) {
    if (args.action === 'add' && listEditMode !== 'inline') {
      statefulLayout.activateItem(listNodeAfterInput, index)
    } else if (args.action === 'move' && typeof activatedBefore === 'number') {
      // the item being edited moves with the others: its index follows it
      const { from, to } = /** @type {{ from: number, to: number }} */(args)
      let followed = activatedBefore
      if (activatedBefore === from) followed = to
      else if (from < activatedBefore && activatedBefore <= to) followed = activatedBefore - 1
      else if (to <= activatedBefore && activatedBefore < from) followed = activatedBefore + 1
      if (statefulLayout.activatedItems[node.fullKey] !== followed) statefulLayout.activateItem(listNodeAfterInput, followed)
    } else if (args.action === 'remove' && typeof activatedBefore === 'number' && activatedBefore !== index) {
      // input() dropped the activation, but the item being edited is not the one that was
      // removed: it is restored, shifted down by one when it was after the removed item, so
      // that the agent does not silently lose the item it was filling
      statefulLayout.activateItem(listNodeAfterInput, activatedBefore > index ? activatedBefore - 1 : activatedBefore)
    }
  }

  const listNode = resolveNode(statefulLayout.stateTree.root, args.path) ?? node
  const { errors, otherErrors, elsewhere } = collectScopedErrors(statefulLayout, listNode)

  // The keys of an added item that no field carries, as setData reports them: a title block
  // added as { type: 'title', text } answered "form is valid" and was saved with no content.
  // Read once the item is activated, as its fields are only hydrated then.
  const orphans = args.action === 'add' && args.value && typeof args.value === 'object' && !Array.isArray(args.value)
    ? findOrphanPaths(args.value, statefulLayout.data, collectDataPaths(statefulLayout.stateTree.root), `${listNode.dataPath}/${index}`)
    : { unknown: [], dropped: [] }

  /** @type {{ valid: boolean, itemCount: number, index: number, moved?: 'same', itemMarkdown?: string, removed?: string, items?: string[], coerced?: string[], generated?: string[], errors: Array<{path: string, message: string}>, otherErrors: number, elsewhere?: Array<{path: string, message: string}>, unknownPaths?: string[], droppedPaths?: string[] }} */
  const result = {
    valid: statefulLayout.valid,
    itemCount: currentData.length,
    index,
    // the list as it now stands, so that its order and content are checked without another read
    items: projectListItems(listNode, statefulLayout),
    errors,
    otherErrors,
    ...(elsewhere ? { elsewhere } : {}),
    ...(coerced ? { coerced } : {}),
    ...(generated ? { generated } : {}),
    ...(removed ? { removed } : {}),
    ...(orphans.unknown.length ? { unknownPaths: orphans.unknown } : {}),
    ...(orphans.dropped.length ? { droppedPaths: orphans.dropped } : {})
  }

  if (args.action === 'add') {
    const itemNode = resolveNode(statefulLayout.stateTree.root, `${args.path}/${index}`)
    if (itemNode) {
      const memo = itemMemo(itemNode, args.value, variantsMemo)
      result.itemMarkdown = projectNodeToMarkdown(itemNode, statefulLayout, 0, undefined, memo, undefined, true)
      // the lists this answer did print are recorded as given
      if (memo !== variantsMemo) variantsMemo?.merge(/** @type {import('../variants-memo.js').VariantsMemo} */(memo))
    }
  }

  return result
}

/**
 * The memo an added item is projected with. An item added with its option chosen by the
 * value only names that option: the whole list (40 options of a portal page block, printed
 * with each add) was most of the answer, for an agent that had just picked one of them.
 * Without a chosen option the list is printed as usual, the agent has one to choose.
 * @param {import('../../state/types.js').StateNode} itemNode
 * @param {unknown} value
 * @param {import('../variants-memo.js').VariantsMemo} [variantsMemo]
 * @returns {import('../variants-memo.js').VariantsMemo | undefined}
 */
function itemMemo (itemNode, value, variantsMemo) {
  if (!variantsMemo || !value || typeof value !== 'object' || Array.isArray(value)) return variantsMemo
  const selector = itemNode.layout.comp === 'one-of-select'
    ? itemNode
    : itemNode.children?.find((child) => child.layout.comp === 'one-of-select')
  const discriminator = selector?.skeleton.discriminator
  if (!selector?.children?.length || discriminator === undefined || !(discriminator in value)) return variantsMemo
  if (variantsMemo.listedAt(selector.skeleton.pointer) !== undefined) return variantsMemo
  // unprinted pointers are not merged back: a later answer still prints the list
  const memo = variantsMemo.clone()
  memo.recordUnprinted(selector.skeleton.pointer, itemNode.parentFullKey ?? '/')
  return memo
}

/**
 * A value of a field holding several values, as an edit of it names it: its title for an
 * object picked from a list (a dataset), else the value itself.
 * @param {import('../../state/index.js').StatefulLayout} statefulLayout
 * @param {import('../../state/types.js').StateNode} node
 * @param {unknown} value
 * @returns {string}
 */
function describeValue (statefulLayout, node, value) {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    try {
      const { title, key } = statefulLayout.prepareSelectItem(node, value)
      if (title && title !== String(value)) return key && key !== title && key !== String(value) ? `${title} (${key})` : String(title)
    } catch {
      // no title expression applies to it: the value itself
    }
  }
  return abbreviateValue(value) ?? String(value)
}

/**
 * The answer of an edit of a field holding several values: no item to activate, its values
 * are the list.
 * @param {import('../../state/index.js').StatefulLayout} statefulLayout
 * @param {import('../../state/types.js').StateNode} node
 * @param {string} path
 * @param {unknown[]} values
 * @param {number} index
 * @param {string[]|undefined} coerced
 * @param {string|undefined} removed
 */
function valuesResult (statefulLayout, node, path, values, index, coerced, removed) {
  const updated = resolveNode(statefulLayout.stateTree.root, path) ?? node
  const { errors, otherErrors, elsewhere } = collectScopedErrors(statefulLayout, updated)
  const stored = Array.isArray(updated.data) ? updated.data : values
  return {
    valid: statefulLayout.valid,
    itemCount: stored.length,
    index,
    items: stored.map((value, i) => `- [${i}] ${describeValue(statefulLayout, updated, value)}`),
    errors,
    otherErrors,
    ...(elsewhere ? { elsewhere } : {}),
    ...(coerced ? { coerced } : {}),
    ...(removed ? { removed } : {})
  }
}

/**
 * Moving an item onto its own place changes nothing: the answer says so.
 * @param {import('../../state/index.js').StatefulLayout} statefulLayout
 * @param {import('../../state/types.js').StateNode} node
 * @param {string} path
 * @param {number} itemCount
 * @param {number} index
 */
function unchangedMove (statefulLayout, node, path, itemCount, index) {
  const { errors, otherErrors, elsewhere } = collectScopedErrors(statefulLayout, resolveNode(statefulLayout.stateTree.root, path) ?? node)
  return { valid: statefulLayout.valid, itemCount, index, moved: /** @type {'same'} */('same'), errors, otherErrors, ...(elsewhere ? { elsewhere } : {}) }
}
