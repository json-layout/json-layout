/**
 * @file The keys a form generates for a new list item
 * @description A list item a person adds in the form starts from its default data, and a
 * `getDefaultData` such as `{ uuid: crypto.randomUUID() }` gives it an identifier no field
 * shows. An item an agent writes whole (setData, editArray add with a value) is not empty,
 * so the state layer never applies that default: a map configuration got layers with no
 * uuid, which the application named `layer_undefined`, twice, and one of them never drew.
 * The keys whose default differs at each evaluation are the generated ones; they are filled
 * in the items a write created or changed, when missing. A default that evaluates the same
 * each time is a value the agent could have chosen otherwise, and is left to it.
 */

import equal from 'fast-deep-equal'
import { resolveNode } from './resolve.js'

/** @typedef {import('../state/types.js').StateNode} StateNode */

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
const isPlainObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value)

/**
 * The keys of an item's default data generated anew at each evaluation, with one value.
 * @param {import('../state/index.js').StatefulLayout} statefulLayout
 * @param {StateNode} itemNode
 * @returns {Record<string, unknown>|undefined}
 */
function generatedKeys (statefulLayout, itemNode) {
  const expression = /** @type {any} */(itemNode.layout).getDefaultData
  if (!expression) return undefined
  let first, second
  try {
    first = statefulLayout.evalNodeExpression(itemNode, expression, undefined)
    second = statefulLayout.evalNodeExpression(itemNode, expression, undefined)
  } catch {
    return undefined
  }
  if (!isPlainObject(first) || !isPlainObject(second)) return undefined
  const keys = Object.keys(first).filter((key) => !equal(first[key], second[key]))
  return keys.length ? Object.fromEntries(keys.map((key) => [key, first[key]])) : undefined
}

/**
 * @param {unknown} data
 * @param {string} path - a data path
 * @returns {unknown}
 */
export function valueAt (data, path) {
  /** @type {any} */
  let current = data
  for (const segment of path.split('/').slice(1)) current = current?.[segment]
  return current
}

/**
 * The lists under a node, not those inside another list's items.
 * @param {StateNode} node
 * @param {StateNode[]} [found]
 * @returns {StateNode[]}
 */
function listsUnder (node, found = []) {
  for (const child of node.children ?? []) {
    if (child.layout.comp === 'list') found.push(child)
    else listsUnder(child, found)
  }
  return found
}

/**
 * Give the list items a write created or changed the defaults of their fields. The form
 * applies a field's default when it shows the field, and an item a person adds is opened
 * to be filled: every field of it is shown once. An item written whole is not, and the
 * items of a list folded to their title show no field at all (a map layer, until it is
 * opened): its defaults never landed, and the application failed on a layer with no
 * colors. Each such item is opened in turn, so the state layer applies them, then the
 * list's item being edited is put back.
 * @param {import('../state/index.js').StatefulLayout} statefulLayout
 * @param {unknown} before - the data before the write
 */
export function applyWrittenItemsDefaults (statefulLayout, before) {
  // Opened through the state layer's internals, not activateItem: that one marks the item as
  // chosen by the person and moves the focus to it, and the person watching the form would see
  // it jump at each write of the agent. The activation as it was after the write is put back
  // whole at the end, keys and explicit marks alike.
  const internals = /** @type {any} */(statefulLayout)
  const activatedBefore = statefulLayout.activatedItems
  const explicitBefore = new Set(internals._explicitActivatedItems)
  const autofocusBefore = internals._autofocusTarget
  let opened = false
  /** @param {string} listKey */
  const visitList = (listKey) => {
    let list = resolveNode(statefulLayout.stateTree.root, listKey)
    if (!list || list.layout.comp !== 'list' || !Array.isArray(list.data)) return
    const count = list.data.length
    for (let index = 0; index < count; index++) {
      const item = list.children?.find((child) => child.key === index)
      if (!item || !isPlainObject(item.data) || equal(valueAt(before, item.dataPath), item.data)) continue
      if (item.options.summary) {
        statefulLayout.activatedItems = { ...statefulLayout.activatedItems, [list.fullKey]: index }
        internals.updateState()
        opened = true
      }
      const shown = resolveNode(statefulLayout.stateTree.root, item.fullKey)
      for (const nested of shown ? listsUnder(shown) : []) visitList(nested.fullKey)
      list = resolveNode(statefulLayout.stateTree.root, listKey) ?? list
    }
  }
  for (const list of listsUnder(statefulLayout.stateTree.root)) visitList(list.fullKey)
  if (!opened) return
  statefulLayout.activatedItems = activatedBefore
  internals._explicitActivatedItems = explicitBefore
  internals._autofocusTarget = autofocusBefore
  internals.updateState()
}

/**
 * The data with the generated keys filled in the list items that differ from `before`, and
 * the paths of the keys filled. The data is returned unchanged (same object) when nothing
 * was missing.
 * @param {import('../state/index.js').StatefulLayout} statefulLayout
 * @param {unknown} before - the data before the write
 * @param {StateNode} [root] - where to look, the whole form by default
 * @param {(item: StateNode) => boolean} [accept] - the items to consider, those that differ from `before` by default
 * @returns {{ data: unknown, filled: string[] }}
 */
export function fillGeneratedKeys (statefulLayout, before, root = statefulLayout.stateTree.root, accept = (item) => !equal(valueAt(before, item.dataPath), item.data)) {
  /** @type {string[]} */
  const filled = []
  /** @type {any} */
  let copy

  /** @param {StateNode} node */
  const visit = (node) => {
    if (node.layout.comp === 'list' && Array.isArray(node.data)) {
      for (const item of node.children ?? []) {
        if (typeof item.key !== 'number' || !isPlainObject(item.data)) continue
        if (!accept(item)) continue
        const generated = generatedKeys(statefulLayout, item)
        if (!generated) continue
        const itemData = /** @type {Record<string, unknown>} */(item.data)
        const missing = Object.keys(generated).filter((key) => itemData[key] === undefined)
        if (!missing.length) continue
        copy ??= structuredClone(statefulLayout.data)
        const target = valueAt(copy, item.dataPath)
        if (!isPlainObject(target)) continue
        for (const key of missing) {
          target[key] = generated[key]
          filled.push(`${item.dataPath}/${key}`)
        }
      }
    }
    for (const child of node.children ?? []) visit(child)
  }
  visit(root)
  return { data: copy ?? statefulLayout.data, filled }
}
