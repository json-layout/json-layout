/**
 * @file Memory of the last suggestions returned for each node path
 * @description Suggestion values can be large objects, they are not returned in full
 * to the agent. They are memorized here so that setFieldValue can reuse the original
 * value from its index.
 *
 * Searches on the same path accumulate rather than replace one another, and indices are
 * absolute across them. Replacing meant a second search silently rebound every index the
 * first had handed out, so an agent applying an index it had been given a moment earlier
 * would set a different value with no error — the worst kind of failure this protocol can
 * produce, since nothing in the transcript looks wrong. A write can change another
 * field's options, so writes drop what they invalidate — see `retainFresh` — and only that:
 * a list dropped by a write that did not touch it cost round 2's agents a call, or their
 * trust in suggestionIndex. Moving a list item takes its lists along (`move`), adding or
 * removing one drops the lists of the items it shifted (`dropUnder`).
 *
 * Paths are node paths (a node's fullKey, as describeState lists them), whatever spelling
 * the agent used: a list item's lists are then all under the list's own path.
 */

import equal from 'fast-deep-equal'

/** @typedef {{value: unknown, title: string, key?: string}} SuggestionItem */

/**
 * Per WebMCP instance memory of the suggestions, keyed by node path.
 */
export class SuggestionsStore {
  /**
   * @private
   * @type {Map<string, SuggestionItem[]>}
   */
  _byPath = new Map()

  /**
   * What the node's items depended on when each path was memorized, so a write can tell
   * whether it invalidated them. See `retainFresh`.
   * @private
   * @type {Map<string, unknown>}
   */
  _cacheKeys = new Map()

  /**
   * Paths that HAD memorized suggestions until a write dropped them. Kept so that the
   * failure can say which of the two things happened: an agent told to "call
   * getFieldSuggestions first" when it did exactly that, one call ago, cannot tell that
   * the list went stale, and the eval shows it stops trusting suggestionIndex entirely.
   * @private
   * @type {Set<string>}
   */
  _invalidated = new Set()

  /**
   * Every value a search answered, per field and per list: never dropped by a write, since
   * a value offered from a list stays one of its values. Keyed by the node path with its
   * item indexes left out, and by the list (its items fingerprint, a resolved URL for a remote
   * picker): a value stays offered to its item wherever a move or a removal takes it, and
   * stops being one when the list the field reads changes. See `wasOffered`.
   * @private
   * @type {Map<string, {values: unknown[], keys: Set<unknown>}>}
   */
  _offered = new Map()

  /**
   * Memorize a search's items and return the index its first item was given. Indices are
   * absolute per path, so an index handed out earlier keeps meaning what the agent saw.
   * @param {string} path
   * @param {SuggestionItem[]} items
   * @param {unknown} [cacheKey] - the node's items fingerprint, what its options depend on
   * @returns {number} the index of the first of these items
   */
  add (path, items, cacheKey) {
    this._invalidated.delete(path)
    this._cacheKeys.set(path, cacheKey)
    const offeredKey = offeredKeyOf(path, cacheKey)
    const offered = this._offered.get(offeredKey) ?? { values: [], keys: new Set() }
    for (const item of items) {
      offered.values.push(item.value)
      // the item's key, which the get-field-suggestions projection leaves out when it is the title
      const key = item.key ?? item.title
      if (typeof key === 'string' ? key !== '' : typeof key === 'number') offered.keys.add(key)
    }
    this._offered.set(offeredKey, offered)
    const known = this._byPath.get(path)
    if (!known) {
      this._byPath.set(path, [...items])
      return 0
    }
    const baseIndex = known.length
    known.push(...items)
    return baseIndex
  }

  /**
   * Count values as offered without memorizing a list: values the agent typed that the
   * field's list holds under their own name (a column key titled by itself).
   * @param {string} path
   * @param {unknown} cacheKey - the node's items fingerprint
   * @param {unknown[]} values
   */
  markOffered (path, cacheKey, values) {
    const offeredKey = offeredKeyOf(path, cacheKey)
    const offered = this._offered.get(offeredKey) ?? { values: [], keys: new Set() }
    offered.values.push(...values)
    this._offered.set(offeredKey, offered)
  }

  /**
   * Drop only the paths a write actually invalidated.
   *
   * Clearing everything on every write was correct but far broader than the hazard it
   * guarded: writing one field cannot change the options of a field whose list does not
   * depend on it, and the eval caught the cost twice on the same case — once recovered in
   * one call, once in three. `isFresh` is given the key recorded at `add` time so the
   * caller can compare it with the node's current items fingerprint
   * (`StatefulLayout#itemsFingerprint`): a resolved URL for a remote picker, so the
   * comparison is exact where it matters, and a value that may differ while the items did
   * not, which over-invalidates in the safe direction.
   * @param {(path: string, cacheKey: unknown) => boolean} isFresh
   */
  retainFresh (isFresh) {
    for (const path of [...this._byPath.keys()]) {
      if (isFresh(path, this._cacheKeys.get(path))) continue
      this._byPath.delete(path)
      this._cacheKeys.delete(path)
      this._invalidated.add(path)
    }
  }

  /**
   * Drop the lists memorized under a list node, from one item on: adding or removing an item
   * shifts the paths of those after it, so what was memorized for them now designates
   * another item. The marks that say a list was dropped move with the items, so the failure
   * message stays true of the item now at each path: an item that had a list says so at its
   * new place, a removed one says nothing, and the item added says it never had one.
   * @param {string} prefix - the list's path
   * @param {number} [fromIndex] - the first item whose path shifted; omitted when the list
   * itself is gone, which drops everything under it, marks included
   * @param {number} [shift] - +1 after an item was added at fromIndex, -1 after the item at
   * fromIndex was removed
   */
  dropUnder (prefix, fromIndex, shift = 0) {
    /**
     * @param {string} path
     * @returns {string|undefined|null} the path's new place, null when the edit leaves it, undefined when it goes
     */
    const shifted = (path) => {
      const index = itemIndexUnder(prefix, path)
      if (index === undefined) return null
      if (fromIndex === undefined) return undefined
      if (index < fromIndex) return null
      if (shift < 0 && index === fromIndex) return undefined
      return `${prefix}/${index + shift}${path.slice(prefix.length + 1 + String(index).length)}`
    }
    /** @type {Set<string>} */
    const invalidated = new Set()
    for (const path of this._invalidated) {
      const next = shifted(path)
      if (next === null) invalidated.add(path)
      else if (next !== undefined) invalidated.add(next)
    }
    for (const path of [...this._byPath.keys()]) {
      const next = shifted(path)
      if (next === null) continue
      this._byPath.delete(path)
      this._cacheKeys.delete(path)
      if (next !== undefined) invalidated.add(next)
    }
    this._invalidated = invalidated
  }

  /**
   * Re-key the lists of the items a move shifted, so each stays with its item: its indexes
   * are kept, they are the ones the agent was handed.
   * @param {string} listPath
   * @param {number} from
   * @param {number} to
   */
  move (listPath, from, to) {
    /** @param {number} index */
    const moved = (index) => {
      if (index === from) return to
      if (from < to && index > from && index <= to) return index - 1
      if (to < from && index >= to && index < from) return index + 1
      return index
    }
    /** @param {string} path */
    const rekey = (path) => {
      const index = itemIndexUnder(listPath, path)
      if (index === undefined) return path
      const rest = path.slice(listPath.length + 1 + String(index).length)
      return `${listPath}/${moved(index)}${rest}`
    }
    this._byPath = new Map([...this._byPath].map(([path, items]) => [rekey(path), items]))
    this._cacheKeys = new Map([...this._cacheKeys].map(([path, key]) => [rekey(path), key]))
    this._invalidated = new Set([...this._invalidated].map(rekey))
  }

  /**
   * Take a copy of another store's memory, which stays untouched.
   * @param {SuggestionsStore} source
   */
  copyFrom (source) {
    this._byPath = new Map([...source._byPath].map(([path, items]) => [path, [...items]]))
    this._cacheKeys = new Map(source._cacheKeys)
    this._invalidated = new Set(source._invalidated)
    this._offered = new Map([...source._offered].map(([key, { values, keys }]) => [key, { values: [...values], keys: new Set(keys) }]))
  }

  /**
   * Take a copy of the values another store saw offered, and nothing else: the memorized
   * lists and their indexes belong to the form they were listed for.
   * @param {SuggestionsStore} source
   */
  copyOfferedFrom (source) {
    this._offered = new Map([...source._offered].map(([key, { values, keys }]) => [key, { values: [...values], keys: new Set(keys) }]))
  }

  /**
   * The paths that have memorized suggestions.
   * @returns {string[]}
   */
  paths () {
    return [...this._byPath.keys()]
  }

  /**
   * @param {string} path
   * @returns {SuggestionItem[]|undefined}
   */
  get (path) {
    return this._byPath.get(path)
  }

  /**
   * Get the full original value memorized for a path at a given index.
   * @param {string} path
   * @param {number} index
   * @returns {unknown}
   */
  getValue (path, index) {
    const items = this._byPath.get(path)
    if (!items) {
      if (this._invalidated.has(path)) {
        throw new Error(`the suggestions memorized for path "${path}" were dropped by a write that may have changed this field's options, call getFieldSuggestions on this path again`)
      }
      // an index read from the list of another field (a sibling, an item of the same list)
      // is the usual cause: name where the lists are, so the mix-up shows
      const elsewhere = closestPaths(path, [...this._byPath.keys()], 3)
      const memorized = elsewhere.length ? `; suggestions are memorized for ${elsewhere.map((p) => `"${p}"`).join(', ')}, not for this one` : ''
      throw new Error(`no suggestion memorized for path "${path}"${memorized}: call getFieldSuggestions on this path first, then use an index it lists`)
    }
    if (!Number.isInteger(index) || index < 0 || index >= items.length) {
      throw new Error(`suggestionIndex ${index} out of bounds for path "${path}" (${items.length} suggestion(s) memorized)`)
    }
    return items[index].value
  }

  /**
   * Whether a value was among the suggestions some search listed for this field, from the
   * list it reads now.
   * @param {string} path
   * @param {unknown} cacheKey - the node's current items fingerprint
   * @param {unknown} value
   * @param {unknown} [itemKey] - the value's item key, for an object value the form stores
   * trimmed to its schema (a data-fair dataset loses its owner, id, slug...): the key is how
   * the state layer itself recognizes the selected item
   * @param {(offered: unknown) => unknown} [asWritten] - how an offered value is stored once
   * written (tolerant input turns a number offered for a text field into its text)
   * @returns {boolean}
   */
  wasOffered (path, cacheKey, value, itemKey, asWritten) {
    const offered = this._offered.get(offeredKeyOf(path, cacheKey))
    if (!offered) return false
    return (itemKey !== undefined && offered.keys.has(itemKey)) || offered.values.some((o) => equal(o, value) || (asWritten !== undefined && equal(asWritten(o), value)))
  }

  /**
   * Forget the memorized lists. The values they offered stay offered: they are still values
   * of those lists, and forgetting them would turn picked values into invented ones.
   */
  clear () {
    for (const path of this._byPath.keys()) this._invalidated.add(path)
    this._byPath.clear()
    this._cacheKeys.clear()
  }
}

/**
 * The paths sharing the most leading segments with a path, at most `max` of them.
 * @param {string} path
 * @param {string[]} paths
 * @param {number} max
 * @returns {string[]}
 */
function closestPaths (path, paths, max) {
  const segments = path.split('/')
  /** @param {string} other */
  const shared = (other) => {
    const parts = other.split('/')
    let i = 0
    while (i < parts.length && i < segments.length && parts[i] === segments[i]) i++
    return i
  }
  return paths.filter((p) => p !== path).sort((a, b) => shared(b) - shared(a)).slice(0, max)
}

/**
 * The index of the item of a list a path is under, or undefined when it is not under one.
 * @param {string} listPath
 * @param {string} path
 * @returns {number|undefined}
 */
function itemIndexUnder (listPath, path) {
  if (!path.startsWith(listPath + '/')) return undefined
  const segment = path.slice(listPath.length + 1).split('/')[0]
  return /^\d+$/.test(segment) ? Number(segment) : undefined
}

/**
 * @param {string} path
 * @param {unknown} cacheKey
 * @returns {string}
 */
function offeredKeyOf (path, cacheKey) {
  let key
  try {
    key = JSON.stringify(cacheKey) ?? ''
  } catch {
    key = String(cacheKey)
  }
  return `${path.replace(/\/\d+(?=\/|$)/g, '/*')}\u0000${key}`
}
