/**
 * @file Projection of fields and nodes for webmcp tools: values, variants, suggestions
 */

import { SECTION_CONTAINERS } from '../state/index.js'
import { variantShapes } from './form-schema.js'
import { isItemsLayout } from '@json-layout/vocabulary'
import { visibleChildren, resolveNode } from './resolve.js'
import { projectDeclaredFields, resolveNodeSchema } from './schema.js'
import { indexErrorsByPath, collectErrors, nodeError } from './errors.js'

/**
 * Suggestion values can be arbitrarily large objects (a whole dataset definition for example),
 * they are kept out of the tools output and retrieved by index with setFieldValue.
 */
/**
 * Longest value inlined in a suggestion listing. Only scalars are ever inlined: a picker
 * shows a person titles, not the objects behind them, and an agent picks a row the same
 * way, by index. Printing a slice of each object cost 61-77% of every suggestion response
 * measured, for bytes the tool's own description tells the agent never to copy.
 */
export const SUGGESTION_VALUE_MAX_LENGTH = 100

/**
 * Longest value rendered in full anywhere the agent reads state. Beyond it a value is
 * named rather than printed: a picked data-fair dataset is 4-13 KB of column schema, and
 * echoing it on the write, again in the state tree and a third time from getData was the
 * single largest cost in the eval — for content the agent applied by index and never had
 * to handle.
 */
export const DISPLAYED_VALUE_MAX_LENGTH = 1000

/** Most revealed or hidden paths named before the list is summarised instead. */
export const REVEALED_PATHS_MAX = 10

/**
 * Longest rendered list of options inlined into a state line instead of being flagged as
 * something to go and fetch. A closed enum is already in hand — the state layer resolves it
 * into itemsCacheKey without a request — so flagging it sent the agent on a round trip for
 * a list nobody had to look up: charts spent two of sixteen calls reading four-const enums,
 * and sortBy, sortOrder, color and strValue would each have cost another.
 */
export const INLINE_ITEMS_MAX_LENGTH = 200
/** Longest inlined list of options with their titles: the titles are what the person sees. */
export const INLINE_TITLED_ITEMS_MAX_LENGTH = 600

/**
 * The options of a node when they are already resolved, and short enough to say out loud.
 *
 * itemsCacheKey is what the state layer fetched or evaluated for this node: an array once
 * the options are known locally, the resolved URL string for a remote picker. So an array
 * is exactly the case where getFieldSuggestions would tell the agent something the form
 * could already have said.
 * @param {import('../state/types.js').StateNode} node
 * @returns {string | undefined} the rendered list, or undefined to keep flagging it
 */
function inlineItems (node) {
  const items = /** @type {any} */(node).itemsCacheKey
  if (!Array.isArray(items) || items.length === 0) return undefined
  const values = items.map((item) => (item && typeof item === 'object' && 'value' in item) ? item.value : item)
  // only a short scalar can be written straight back; an object value has to be applied by
  // suggestionIndex, so stating it would cost bytes and still leave the agent a lookup
  if (!values.every((v) => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean')) return undefined
  // The title is what the person sees: a judged run told the person to pick
  // « event-catalog » where the screen says « Catalogue d'événements ».
  const titled = items.map((item, i) => {
    const title = item && typeof item === 'object' && typeof item.title === 'string' ? item.title : undefined
    const value = JSON.stringify(values[i])
    return title && title.toLowerCase() !== String(values[i]).toLowerCase() ? `${value} (${title})` : value
  })
  if (titled.some((t, i) => t !== JSON.stringify(values[i]))) {
    const rendered = `[${titled.join(', ')}]`
    if (rendered.length <= INLINE_TITLED_ITEMS_MAX_LENGTH) return rendered
  }
  const rendered = JSON.stringify(values)
  return rendered.length <= INLINE_ITEMS_MAX_LENGTH ? rendered : undefined
}

/**
 * Longest help inlined on a node the agent did not ask about. Help is written for someone
 * looking at a form, where it sits behind a "?" icon and is read on demand; inlined into
 * every state read it is pushed instead, and portal-page spends 782 characters of SEO
 * advice on a field no agent in the eval has ever filled. Past this length it is named and
 * left to be fetched, the same bargain oversized values get. Short help stays inline
 * whatever the node — it is the kind that changes what an agent writes, such as a negative
 * height meaning automatic sizing.
 */
export const HELP_MAX_LENGTH = 300

/** the few named entities that show up in form help, plus the numeric forms */
const NAMED_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }

/**
 * Help is authored as HTML for a browser. An agent reads text, so the markup is pure cost —
 * `&#39;` is not merely wasted, it is harder to read than the apostrophe it stands for —
 * and the newlines between block tags break the one-line-per-node markdown the state tree
 * is made of.
 * @param {string} html
 * @returns {string}
 */
export function helpToText (html) {
  return html
    .replace(/<li\b[^>]*>/gi, ' - ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&([a-z]+);/gi, (m, name) => /** @type {any} */(NAMED_ENTITIES)[name.toLowerCase()] ?? m)
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Which nodes are currently rendered, by path. A node hidden by a layout `if` stays in
 * the tree as comp "none", so what a write changes there is visibility rather than the
 * set of paths — comparing paths alone would report nothing. A node governed by a schema
 * if/then is the other way round: it is absent until the condition holds, so the set of
 * paths is all there is to compare. Recording both facts lets one diff serve both.
 * @param {import('../state/types.js').StateNode} node
 * @param {Map<string, {comp: string, owns: boolean}>} [into]
 * @returns {Map<string, {comp: string, owns: boolean}>}
 */
export function visibilitySnapshot (node, into = new Map()) {
  // `owns` separates a field from the wrappers around it. A condition turning true brings
  // its `$then` section along with the fields inside it, and naming the section among the
  // things that "became available" would point the agent at a path it cannot write.
  if (node.fullKey !== undefined) into.set(node.fullKey, { comp: node.layout?.comp, owns: node.dataPath !== node.parentDataPath })
  for (const child of node.children ?? []) visibilitySnapshot(child, into)
  return into
}

/**
 * What a write turned visible or invisible.
 *
 * A field can arrive two ways: a layout `if` toggles a node that already exists between
 * comp "none" and its real component, while a schema-level if/then has no node at all
 * until the condition holds and then creates one. Both are the same event to an agent —
 * something it must now fill that it could not before — so both count.
 *
 * `activated` is the variant selector a write just switched, if any. Activating a variant
 * replaces a whole branch, and setFieldValue already lists the branch it activated;
 * counting those nodes here too would print the same subtree twice.
 * @param {Map<string, {comp: string, owns: boolean}>} before
 * @param {Map<string, {comp: string, owns: boolean}>} after
 * @param {string} [activated] - fullKey of a variant selector whose subtree is reported elsewhere
 * @returns {{ revealed: string[], hidden: string[] }}
 */
export function diffVisibility (before, after, activated) {
  /** @type {string[]} */
  const revealed = []
  /** @type {string[]} */
  const hidden = []
  /** @param {string} path */
  const reportedElsewhere = (path) => activated !== undefined && (path === activated || path.startsWith(activated + '/'))
  for (const [path, node] of after) {
    if (reportedElsewhere(path)) continue
    const was = before.get(path)
    if (was === undefined) {
      if (node.comp !== 'none' && node.owns) revealed.push(path)
    } else if (was.comp === 'none' && node.comp !== 'none') revealed.push(path)
    else if (was.comp !== 'none' && node.comp === 'none') hidden.push(path)
  }
  // A condition turning false takes its subtree away entirely rather than hiding it. That
  // is worth one line: an agent holding a path from an earlier describeState would
  // otherwise keep trying to write somewhere that no longer exists.
  for (const [path, node] of before) {
    if (after.has(path) || reportedElsewhere(path)) continue
    if (node.comp !== 'none' && node.owns) hidden.push(path)
  }
  return { revealed, hidden }
}

/**
 * @param {{ revealed: string[], hidden: string[] }} diff
 * @returns {string}
 */
export function formatVisibilityDiff (diff) {
  /**
   * @param {string[]} paths
   * @param {string} what
   * @returns {string}
   */
  const line = (paths, what) => {
    if (!paths.length) return ''
    const shown = paths.slice(0, REVEALED_PATHS_MAX).join(', ')
    const rest = paths.length > REVEALED_PATHS_MAX ? `, and ${paths.length - REVEALED_PATHS_MAX} more` : ''
    return `\n${paths.length} field(s) ${what}: ${shown}${rest}`
  }
  return line(diff.revealed, 'became available') + line(diff.hidden, 'are no longer available')
}

/**
 * Render a value for the agent: in full when it is small enough to be worth reading,
 * otherwise named with its kind and size so the agent knows what is there without paying
 * for it. It can always read a node's own subtree with describeState.
 * @param {unknown} value
 * @returns {string | undefined}
 */
export function abbreviateValue (value) {
  const json = JSON.stringify(value)
  if (json === undefined || json.length <= DISPLAYED_VALUE_MAX_LENGTH) return json
  if (Array.isArray(value)) return `<array of ${value.length} items, ${json.length} chars — call getData with this path to read it>`
  if (value !== null && typeof value === 'object') return `<object, ${json.length} chars — call getData with this path to read it>`
  return `<${typeof value}, ${json.length} chars>`
}

const constraintKeys = {
  'number-field': ['min', 'max', 'step', 'precision'],
  slider: ['min', 'max', 'step'],
  'date-picker': ['min', 'max', 'format'],
  'date-time-picker': ['min', 'max'],
  'time-picker': ['min', 'max'],
  combobox: ['separator'],
  'number-combobox': ['separator']
}

/** @type {Record<string, string>} */
export const compToType = {
  'text-field': 'text',
  'number-field': 'number',
  textarea: 'textarea',
  checkbox: 'boolean',
  'date-picker': 'date',
  'date-time-picker': 'datetime',
  'time-picker': 'time',
  select: 'select',
  autocomplete: 'autocomplete',
  combobox: 'combobox',
  'number-combobox': 'number-combobox',
  'one-of-select': 'variant-selector',
  list: 'array',
  section: 'section',
  slider: 'slider',
  'file-input': 'file',
  slot: 'slot',
  'composite-slot': 'composite-slot',
  // where vertical tabs show is the rendering's: the portal editor shows them as a row above the form
  'vertical-tabs': 'tabs'
}

/**
 * @param {string} comp
 * @returns {string[]|undefined}
 */
function getConstraintKeys (comp) {
  // @ts-ignore - complex union type not fully represented
  return constraintKeys[comp]
}

/**
 * A list item rendered as a summary is read-only only because the list did not activate it,
 * the agent should not be told that this item cannot be edited.
 * @param {import('../state/types.js').StateNode} node
 * @param {import('../state/index.js').StatefulLayout} statefulLayout
 * @returns {boolean}
 */
function isEditableListItemSummary (node, statefulLayout) {
  if (!node.options.summary) return false
  if (node.parentFullKey === null || node.parentFullKey === undefined) return false
  const parent = resolveNode(statefulLayout.stateTree.root, node.parentFullKey)
  if (!parent || parent.layout.comp !== 'list' || parent.options.readOnly) return false
  // a list that does not allow item edition really has read-only items
  const listActions = /** @type {Record<string, unknown>} */(parent.layout).listActions
  if (Array.isArray(listActions) && !listActions.includes('edit')) return false
  return true
}

/**
 * readOnly is inherited by everything below a list item rendered as a summary, so the exemption
 * has to look at the ancestors too: the fields of such an item are writable, and presenting them
 * as read-only makes an agent skip fields it is allowed to fill. Only walked for a readOnly node.
 * @param {import('../state/types.js').StateNode} node
 * @param {import('../state/index.js').StatefulLayout} statefulLayout
 * @returns {boolean}
 */
export function isReadOnly (node, statefulLayout) {
  if (!node.options.readOnly) return false
  /** @type {import('../state/types.js').StateNode|undefined} */
  let current = node
  while (current) {
    if (isEditableListItemSummary(current, statefulLayout)) return false
    const parentFullKey = current.parentFullKey
    if (parentFullKey === null || parentFullKey === undefined) break
    current = resolveNode(statefulLayout.stateTree.root, parentFullKey)
  }
  return true
}

/**
 * A node whose value is picked as a whole from getItems (a select or an autocomplete over
 * objects) declares properties that are not nodes of the form: it is filled from
 * getFieldSuggestions, never field by field. A list is itemsBased too, but its items do
 * become real nodes, so its declared fields remain useful.
 * @param {import('../state/types.js').StateNode} node
 * @param {import('../state/index.js').StatefulLayout} statefulLayout
 * @returns {boolean}
 */
function isValuePickedFromItems (node, statefulLayout) {
  if (node.layout.comp === 'list') return false
  return isItemsLayout(node.layout, statefulLayout.compiledLayout.components)
}

/**
 * Whether this field's options cannot be fetched yet because the request that would
 * produce them cannot be built.
 *
 * The state layer resolves a remote list's URL up front and stores it as `itemsCacheKey`;
 * when the expression THROWS — because it reads a field nobody has filled in — the key is
 * null. That is a different situation from "your query matched nothing" and from "this
 * field has no list", and all three used to arrive as the same four words. The review that
 * prompted this put 45% of the option lists across thirty real applications in this state
 * until some other field is written first, so it is the common case, not an edge.
 * @param {import('../state/types.js').StateNode} node
 * @returns {boolean}
 */
export function suggestionsBlocked (node) {
  return node.itemsCacheKey === null
}

/**
 * The expression a blocked list is waiting on, so the answer can say what to go and set.
 * @param {import('../state/types.js').StateNode} node
 * @returns {string|undefined}
 */
export function suggestionsSource (node) {
  const getItems = /** @type {any} */(node.layout).getItems
  const expr = getItems?.url?.expr ?? getItems?.expr
  return typeof expr === 'string' ? expr : undefined
}

/**
 * The title of a variant of a union, with the discriminator value behind it when the union
 * has one: a judged run added a menu item as { type: 'free' } from the label « Page libre »,
 * the value ('generic') being written nowhere.
 * @param {import('../state/types.js').StateNode} node - the union's $oneOf node
 * @param {import('../state/index.js').StatefulLayout} statefulLayout
 * @param {{ key: number, title: string }} variant
 * @returns {string}
 */
export function variantTitle (node, statefulLayout, variant) {
  const discriminator = node.skeleton.discriminator
  const tree = node.skeleton.childrenTrees?.[variant.key]
  const value = discriminator !== undefined && tree !== undefined
    ? statefulLayout.compiledLayout.skeletonTrees[tree]?.discriminatorValue
    : undefined
  return value === undefined ? variant.title : `${variant.title} (${discriminator}=${JSON.stringify(value)})`
}

/**
 * Whether this node can actually answer getFieldSuggestions.
 *
 * isItemsLayout only says the component KIND is items-based; it is true of a plain array
 * of strings, which renders as a combobox and has no source of items at all. The state
 * layer asks a stricter question — state-node.js gates prefetching on
 * `layout.items || layout.getItems`, and index.js throws "missing items or getItems
 * parameters" when neither produces any — so announcing the flag on kind alone promises
 * the agent something the tool cannot deliver. The fill-form guide tells agents they MUST
 * call getFieldSuggestions whenever they see the flag, so they obey and hit that error.
 * @param {import('../state/types.js').StateNode} node
 * @param {import('../state/index.js').StatefulLayout} statefulLayout
 * @returns {boolean}
 */
function hasSuggestions (node, statefulLayout) {
  if (!isItemsLayout(node.layout, statefulLayout.compiledLayout.components)) return false
  return !!(node.layout.items ?? node.layout.getItems)
}

/**
 * Project a single field result for slim mutation responses
 * @param {import('../state/types.js').StateNode} node
 * @param {import('../state/index.js').StatefulLayout} statefulLayout
 * @returns {{ path: string, type: string, data: unknown, error?: string }}
 */
export function projectFieldResult (node, statefulLayout) {
  /** @type {{ path: string, type: string, data: unknown, error?: string }} */
  const out = {
    path: node.fullKey,
    type: compToType[node.layout.comp] || node.layout.comp,
    data: node.data
  }
  const error = nodeError(node, indexErrorsByPath(statefulLayout.stateTree.root))
  if (error) out.error = error
  return out
}

/** @type {Record<string, string>} */
const schemaTypeToType = { string: 'text', number: 'number', integer: 'integer', boolean: 'boolean' }

/**
 * Whether a field holds several values in one component: an array of scalars, a select
 * with `multiple`, a string joined by a `separator`. The normalization sets `multiple` on
 * all three. Shown as a select with its values, round 2's agents wrote one scalar to
 * « Activités » and « Publics » and got "must be array" (data-fair-line r1, r2 #12–#13).
 * @param {import('../state/types.js').StateNode} node
 * @returns {boolean}
 */
export function isMultiValued (node) {
  return /** @type {any} */(node.layout).multiple === true && node.layout.comp !== 'list'
}

/**
 * Whether a field holds its several values as an array: a select or an autocomplete with
 * `multiple`, not a list with an item form, not a text joined by a separator. Each of its
 * suggestions is one of its values.
 * @param {import('../state/types.js').StateNode} node
 * @param {import('../state/index.js').StatefulLayout} statefulLayout
 * @returns {boolean}
 */
export function holdsListOfValues (node, statefulLayout) {
  return isMultiValued(node) && /** @type {any} */(resolveNodeSchema(node, statefulLayout))?.type === 'array'
}

/**
 * The item key of an object value, as the state layer computes it to recognize the
 * selected item: the form stores such a value trimmed to its schema, so it no longer
 * equals the item it was picked from.
 * @param {import('../state/index.js').StatefulLayout} statefulLayout
 * @param {import('../state/types.js').StateNode} node
 * @param {unknown} value
 * @returns {string|number|undefined}
 */
export function selectItemKey (statefulLayout, node, value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  try {
    const key = statefulLayout.prepareSelectItem(node, value).key
    return typeof key === 'string' ? (key === '' || key === String(value) ? undefined : key) : typeof key === 'number' ? key : undefined
  } catch {
    return undefined
  }
}

/**
 * The type of each value of a multi-valued field.
 * @param {import('../state/types.js').StateNode} node
 * @param {import('../state/index.js').StatefulLayout} statefulLayout
 * @returns {string}
 */
export function multiValuedItemType (node, statefulLayout) {
  if (node.layout.comp === 'number-combobox') return 'number'
  const schema = /** @type {any} */(resolveNodeSchema(node, statefulLayout))
  const type = schema?.type === 'array' ? schema.items?.type : schema?.type
  return (typeof type === 'string' && schemaTypeToType[type]) || 'text'
}

/**
 * The value of a multi-valued field as the list it is: an unset one is an empty list. A
 * separator-joined string stays as stored, the schema wants a string.
 * @param {import('../state/types.js').StateNode} node
 * @returns {unknown}
 */
export function multiValuedData (node) {
  return node.data === undefined ? [] : node.data
}

/**
 * The variant selector that tells an item of a list apart: the item itself, or one of its
 * direct fields (a portal page element is a section holding a `$oneOf`).
 * @param {import('../state/types.js').StateNode} item
 * @returns {import('../state/types.js').StateNode | undefined}
 */
export function itemSelector (item) {
  if (item.layout.comp === 'one-of-select') return item
  return visibleChildren(item).find((child) => child.layout.comp === 'one-of-select')
}

/**
 * @param {import('../state/types.js').StateNode} selector
 * @returns {Array<{ key: number, title: string }>}
 */
export function variantsOf (selector) {
  const oneOfItems = /** @type {any} */(selector.layout).oneOfItems
  return Array.isArray(oneOfItems) ? oneOfItems.filter((item) => !item.header) : []
}

/**
 * The option a selector has active: its first child is the activated branch.
 * @param {import('../state/types.js').StateNode} selector
 * @returns {{ key: number, title: string } | undefined}
 */
export function activeVariant (selector) {
  const activeKey = selector.children?.[0]?.key
  return variantsOf(selector).find((v) => v.key === activeKey)
}

/**
 * Format a projected node as a markdown line for LLM-readable output.
 * @param {import('../state/types.js').StateNode} node
 * @param {import('../state/index.js').StatefulLayout} statefulLayout
 * @param {number} [depth]
 * @param {Record<string, string>} [errorsByPath] - computed on the root node when not given
 * @param {import('./variants-memo.js').VariantsMemo} [variantsMemo] - when given, a variant
 * list already printed for the same schema node is replaced by a pointer back to it
 * @param {boolean} [screen] - false for a form edited with no screen: no section is "open"
 * @param {boolean} [potential] - list the fields each option of a choice brings, chosen or not
 * @returns {string}
 */
export function projectNodeToMarkdown (node, statefulLayout, depth = 0, errorsByPath = indexErrorsByPath(statefulLayout.stateTree.root), variantsMemo, screen = true, potential = false) {
  const indent = '  '.repeat(depth)
  const multiValued = isMultiValued(node)
  const type = multiValued ? `list of ${multiValuedItemType(node, statefulLayout)}` : (compToType[node.layout.comp] || node.layout.comp)
  const layout = /** @type {Record<string, unknown>} */(node.layout)

  // build metadata tags
  const meta = [type]
  const error = nodeError(node, errorsByPath)
  if (node.skeleton.required) meta.push('required')
  if (isReadOnly(node, statefulLayout)) meta.push('readOnly')
  if (error) meta.push('error')
  if (node.modified) meta.push('modified')

  // constraints, from the layout for what the component renders and from the skeleton for
  // what ajv enforces but nothing else would say — a precompiled layout has no raw schema
  const keys = getConstraintKeys(node.layout.comp)
  if (keys) {
    for (const k of keys) {
      const v = layout[k]
      if (v !== undefined && v !== null) meta.push(`${k}=${v}`)
    }
  }
  for (const [k, v] of Object.entries(node.skeleton.constraints ?? {})) {
    meta.push(`${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`)
  }

  // variants
  if (node.layout.comp === 'one-of-select' && Array.isArray(layout.oneOfItems)) {
    const selected = layout.oneOfItems.find((item) => item.selected)
    if (selected) meta.push(`selected=${selected.key}`)
  }

  if (hasSuggestions(node, statefulLayout)) {
    // a closed list is stated, not advertised: the guide tells the agent it must fetch
    // whatever is flagged, so flagging what is already known is what bought the round trip
    const inlined = inlineItems(node)
    if (inlined) meta.push(`values=${inlined}`)
    // and a list that cannot be fetched yet says so here, before the agent spends a call
    // finding out — the answer it would get names no cause it could act on
    else if (suggestionsBlocked(node)) meta.push('suggestions once another field is set')
    else meta.push('suggestions')
  }

  // array item count
  if (node.layout.comp === 'list' && Array.isArray(node.data)) {
    meta.push(`${node.data.length} items`)
  }

  const path = node.fullKey || '/'
  let line = `${indent}- ${path} (${meta.join(', ')})`

  if (typeof layout.label === 'string') line += ` label="${layout.label}"`
  else if (typeof layout.title === 'string') line += ` title="${layout.title}"`

  const children = visibleChildren(node)

  // value for leaf nodes (no children or empty children)
  if (children.length === 0) {
    const value = abbreviateValue(multiValued ? multiValuedData(node) : node.data)
    line += value === undefined ? ' not set' : ` value=${value}`
  }

  // Help is the guidance a model cannot infer — that a negative height means automatic
  // sizing, say. Long help is named rather than printed unless this node is the one that
  // was asked about.
  if (typeof node.layout.help === 'string' && node.layout.help) {
    const help = helpToText(node.layout.help)
    if (help.length <= HELP_MAX_LENGTH || depth === 0) line += ` help="${help}"`
    else if (help) line += ` help=<${help.length} chars — describeState ${path} to read it>`
  }

  if (error) line += ` — ${error}`

  const lines = [line]

  // variants list
  if (node.layout.comp === 'one-of-select' && Array.isArray(layout.oneOfItems)) {
    const variants = layout.oneOfItems.filter((item) => !item.header)
    // Which branch is live was only ever implied, by the index in the path of the section
    // printed underneath. That reads as "a branch exists" rather than "this one is
    // active", and an agent that cannot tell the two apart cannot tell a switch that
    // worked from one that did nothing — which is the whole question it asks a variant
    // selector. The activated branch is always this node's first child.
    const activeKey = node.children?.[0]?.key
    const listedAt = variantsMemo?.listedAt(node.skeleton.pointer)
    if (listedAt === undefined) {
      variantsMemo?.record(node.skeleton.pointer, path)
      lines.push(...variantLines(node, statefulLayout, `${indent}  `, potential, activeKey))
    } else if (variantsMemo?.listedUnderList(node.skeleton.pointer)) {
      // every item of a list holds the same union: its options are given once, under the
      // list, and an item only says which one it holds (round 2: 91 KB for 11 page blocks)
      const active = variants.find((v) => v.key === activeKey)
      const options = optionsListedAt(variantsMemo, node, variants.length, listedAt)
      lines.push(active
        ? `${indent}  - variant ${active.key}: ${active.title} (active), ${options}`
        : `${indent}  - no option chosen yet, ${options}`)
    } else {
      // a recursive schema reaches the same union at many paths; the list is a constant,
      // so name where it was given rather than repeat it — but which branch is active is
      // this node's own, so it still has to be said here
      const active = variants.find((v) => v.key === activeKey)
      const activeLabel = active ? ` (variant ${active.key}: ${active.title} active)` : ''
      lines.push(`${indent}  - ${variants.length} variants${activeLabel}, the same list already given for ${listedAt} — call describeState on ${path} to see them again`)
    }
  }

  if (node.layout.comp === 'list' && variantsMemo) lines.push(...listOptionsLines(node, statefulLayout, `${indent}  `, variantsMemo, children, potential))

  // recurse children; in a container that shows one section at a time, say which one is open:
  // the sub-agent told people a tab was open that was not, having no way to know
  const openIndex = screen && SECTION_CONTAINERS.includes(node.layout.comp) ? statefulLayout.activeSectionIndex(node) : undefined
  const openKey = openIndex !== undefined ? node.children?.[openIndex]?.fullKey : undefined
  for (const child of children) {
    const childMarkdown = projectNodeToMarkdown(child, statefulLayout, depth + 1, errorsByPath, variantsMemo, screen, potential)
    lines.push(child.fullKey === openKey ? childMarkdown.replace(/^([^\n]*)/, '$1 (open)') : childMarkdown)
  }

  // fields known from the skeleton but not hydrated in the state tree, skipped on a node fed by
  // getItems: its properties are not separate nodes, it is filled from getFieldSuggestions
  // a slot is a custom component bound to its parent's data (a preview): its "fields" are
  // edited elsewhere in the form, and listing them re-listed whole configurations — 310 of
  // the 757 lines of data-fair's portal editor
  if (children.length === 0 && node.skeleton.children?.length &&
    node.layout.comp !== 'slot' &&
    !isValuePickedFromItems(node, statefulLayout)) {
    for (const field of projectDeclaredFields(node, statefulLayout)) {
      const fieldMeta = ['declared']
      if (field.type) fieldMeta.unshift(field.type)
      if (field.required) fieldMeta.push('required')
      if (field.enum) fieldMeta.push(`enum=${JSON.stringify(field.enum)}`)
      lines.push(`${indent}  - ${field.path} (${fieldMeta.join(', ')})`)
    }
  }

  return lines.join('\n')
}

/**
 * Where the options of a choice were listed, earlier in the same answer, when they are not
 * listed again. An item read alone prints them nowhere: it names the selector that lists them.
 * @param {import('./variants-memo.js').VariantsMemo | undefined} variantsMemo
 * @param {import('../state/types.js').StateNode} selector
 * @param {number} count
 * @param {string} listedAt
 * @returns {string}
 */
export function optionsListedAt (variantsMemo, selector, count, listedAt) {
  if (variantsMemo?.unprinted(selector.skeleton.pointer)) return `one of ${count} options (describeState ${selector.fullKey} to list them)`
  return `one of the ${count} options listed under ${listedAt}`
}

/**
 * One line per option of a variant selector, with the fields each brings when asked.
 * @param {import('../state/types.js').StateNode} selector
 * @param {import('../state/index.js').StatefulLayout} statefulLayout
 * @param {string} indent
 * @param {boolean} potential
 * @param {unknown} [activeKey]
 * @returns {string[]}
 */
export function variantLines (selector, statefulLayout, indent, potential, activeKey) {
  const shapes = potential ? variantShapes(statefulLayout.compiledLayout, selector.skeleton.pointer) : {}
  return variantsOf(selector).map((v) => {
    const shape = shapes[String(v.key)] ? ` — ${shapes[String(v.key)]}` : ''
    return `${indent}- variant ${v.key}: ${variantTitle(selector, statefulLayout, v)}${v.key === activeKey ? ' (active)' : ''}${shape}`
  })
}

/**
 * The options of the union every item of a list holds, given once under the list. Each item's
 * selector then names only the option it holds. Nothing when the items hold no union, or when
 * the same union was already listed (a nested list of the same elements).
 * @param {import('../state/types.js').StateNode} list
 * @param {import('../state/index.js').StatefulLayout} statefulLayout
 * @param {string} indent
 * @param {import('./variants-memo.js').VariantsMemo} variantsMemo
 * @param {import('../state/types.js').StateNode[]} items
 * @param {boolean} potential
 * @returns {string[]}
 */
export function listOptionsLines (list, statefulLayout, indent, variantsMemo, items, potential) {
  for (const item of items) {
    const selector = itemSelector(item)
    if (!selector) continue
    if (variantsMemo.listedAt(selector.skeleton.pointer) !== undefined) return []
    const path = list.fullKey || '/'
    variantsMemo.record(selector.skeleton.pointer, path, true)
    const at = `${path}/<index>${selector.fullKey.slice(item.fullKey.length)}`
    return [
      `${indent}- options of each item, chosen at ${at} (describeState on ${at}/<option> to see what an option holds):`,
      ...variantLines(selector, statefulLayout, `${indent}  `, potential)
    ]
  }
  return []
}

/**
 * An item of a list of unions asked for alone holds one option of the union every item holds:
 * record the options as named but printed nowhere, so the item says which one it holds, names
 * its selector to list the others, and shows only that option's fields, as the outline does.
 * Round 3: one page block answered its 40 options again before its fields, 6.2 KB judged
 * bulky. An item with no option chosen yet still lists them, it is where one is chosen.
 * @param {import('../state/types.js').StateNode} item
 * @param {import('../state/index.js').StatefulLayout} statefulLayout
 * @param {import('./variants-memo.js').VariantsMemo} variantsMemo
 */
export function recordItemOptionsUnderList (item, statefulLayout, variantsMemo) {
  if (typeof item.key !== 'number' || item.parentFullKey == null) return
  const list = resolveNode(statefulLayout.stateTree.root, item.parentFullKey)
  if (!list || list.layout.comp !== 'list') return
  const selector = itemSelector(item)
  if (!selector || !activeVariant(selector)) return
  variantsMemo.recordUnprinted(selector.skeleton.pointer, list.fullKey || '/')
}

/**
 * Format a state tree as markdown for LLM-readable output.
 * @param {import('../state/types.js').StateTree} stateTree
 * @param {import('../state/index.js').StatefulLayout} statefulLayout
 * @param {import('./variants-memo.js').VariantsMemo} [variantsMemo]
 * @param {boolean} [screen]
 * @param {boolean} [potential]
 * @returns {string}
 */
export function projectStateTreeToMarkdown (stateTree, statefulLayout, variantsMemo, screen = true, potential = false) {
  return [
    ...stateHeaderLines(stateTree, statefulLayout),
    'Fields:',
    projectNodeToMarkdown(stateTree.root, statefulLayout, 0, undefined, variantsMemo, screen, potential)
  ].join('\n')
}

/**
 * Validity and errors of the whole form, the head of a description of its whole state.
 * @param {import('../state/types.js').StateTree} stateTree
 * @param {import('../state/index.js').StatefulLayout} statefulLayout
 * @returns {string[]}
 */
export function stateHeaderLines (stateTree, statefulLayout) {
  const errors = collectErrors(statefulLayout)
  const validLine = stateTree.valid
    ? 'valid: true, no errors'
    : `valid: false, ${errors.length} error(s)`

  const lines = [validLine, '']

  if (!stateTree.valid && errors.length > 0) {
    lines.push('Errors:')
    for (const e of errors) {
      lines.push(`- ${e.path}: ${e.message}`)
    }
    lines.push('')
  }
  return lines
}

/**
 * @typedef {{index: number, title: string, key?: string, value?: unknown, valueOmitted?: boolean, valueLength?: number}} ProjectedSuggestion
 */

/**
 * Project suggestions for the tools output: anything but a short scalar is identified by
 * its title and key alone, and referred to by index instead of copied around.
 * @param {Array<{value: unknown, title: string, key?: string}>} items
 * @param {number} [baseIndex] - index of the first item, as the store assigned it
 * @returns {ProjectedSuggestion[]}
 */
export function projectSuggestions (items, baseIndex = 0) {
  return items.map((item, index) => {
    /** @type {ProjectedSuggestion} */
    const out = { index: baseIndex + index, title: suggestionTitle(item) }
    // only a plain key identifies anything: an object key (a page reference picked whole)
    // printed as "[object Object]" next to its title
    const key = /** @type {unknown} */(item.key)
    if ((typeof key === 'string' || typeof key === 'number') && key !== item.title) out.key = String(key)
    const json = JSON.stringify(item.value)
    if (json === undefined) return out
    // Short scalars stay: agents batch those straight into setData rather than spending a
    // round-trip applying an index. Anything else is identified by its title and key, and
    // applied by index — the value itself never has to reach the agent.
    const isScalar = item.value === null || ['string', 'number', 'boolean'].includes(typeof item.value)
    if (isScalar && json.length <= SUGGESTION_VALUE_MAX_LENGTH) {
      out.value = item.value
    } else {
      out.valueOmitted = true
      out.valueLength = json.length
    }
    return out
  })
}

/** Longest JSON of an object value standing in for a suggestion's missing title. */
const SUGGESTION_JSON_TITLE_MAX_LENGTH = 80

/**
 * The title of a suggestion as a person would read it: its own when it has one, else the value,
 * an object as a short JSON — never "[object Object]".
 * @param {{value: unknown, title: string}} item
 * @returns {string}
 */
function suggestionTitle (item) {
  if (typeof item.title === 'string' && item.title && !/^\[object \w+\]$/.test(item.title)) return item.title
  if (typeof item.title === 'number') return String(item.title)
  const value = item.value
  if (value === null || typeof value !== 'object') return String(value)
  const json = JSON.stringify(value)
  return json.length > SUGGESTION_JSON_TITLE_MAX_LENGTH ? `${json.slice(0, SUGGESTION_JSON_TITLE_MAX_LENGTH - 1)}…` : json
}

/**
 * Format field suggestions as markdown for LLM-readable output.
 * @param {ProjectedSuggestion[]} suggestions
 * @param {string} [blockedOn] - the expression the list is waiting on, when it has one
 * @param {string} [unmatchedQuery] - the query, when none of the suggestions holds a word of it
 * @returns {string}
 */
export function formatSuggestions (suggestions, blockedOn, unmatchedQuery) {
  if (suggestions.length === 0) {
    if (blockedOn) return `No options yet: this field's list comes from \`${blockedOn}\`, and that cannot be resolved until the data it reads is set. Fill that field first, then ask again.`
    return 'No option matched. The list exists but nothing came back for this query — try a broader one, or omit the query to see what there is.'
  }
  const apply = 'apply one with setFieldValue and its suggestionIndex and suggestionTitle (or copy a short value):'
  const lines = [unmatchedQuery
    ? `No suggestion matches ${JSON.stringify(unmatchedQuery)} closely; ${suggestions.length} other option(s), ${apply}`
    : `${suggestions.length} suggestion(s), ${apply}`]
  for (const suggestion of suggestions) {
    const title = suggestion.key ? `${suggestion.title} (${suggestion.key})` : suggestion.title
    if (suggestion.valueOmitted) {
      // the title comes with the index: a call carrying both says which option it picks
      lines.push(`- [${suggestion.index}] ${title} — apply with suggestionIndex=${suggestion.index}${suggestion.title ? `, suggestionTitle=${JSON.stringify(suggestion.title)}` : ''}`)
    } else {
      lines.push(`- [${suggestion.index}] ${title} — value=${JSON.stringify(suggestion.value)}`)
    }
  }
  return lines.join('\n')
}
