/**
 * @file A stateful form session over one resource: load, edit through the core
 * tools, save. The consumer supplies the I/O; the session supplies the form.
 */

import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

import { StatefulLayout } from '@json-layout/core/state'
import { WebMCP, generateSkill } from '@json-layout/core/webmcp'

import { unwrapEnvelope } from './envelope.js'
import { resolveCompiledLayout } from './layout-cache.js'

/** @typedef {import('./types.js').SaveContext} SaveContext */
/** @typedef {import('./types.js').FormTool} FormTool */
/** @typedef {import('./types.js').FormPreview} FormPreview */
/** @typedef {import('./types.js').SessionSpec} SessionSpec */
/** @typedef {import('./types.js').SessionStatus} SessionStatus */
/**
 * @typedef {object} SaveOutcome
 * @property {unknown} version - the version the save reported, if any
 * @property {boolean} [emptied] - a session creating records emptied its form for the next one
 * @property {boolean} [dropped] - an edit landed during the save was emptied with it
 * @property {string[]} [serverChanged] - the paths the server's copy changed from what was sent
 * @property {unknown} [serverCopy] - the server's copy, which the answer reads the changed values from
 * @property {boolean} [serverCopyPending] - an edit landed during the save, so the form kept it and not the server's copy
 */

/** @typedef {import('./types.js').CallOptions} CallOptions */

/** The refusal of a call that can store, made on a session changed since its preview. */
export const STALE_REVISION = 'the form changed since this call was reviewed; call it again'

const staleResult = () => ({ content: [{ type: 'text', text: STALE_REVISION }], isError: true })

/**
 * How a session persists its document: `explicit`, only when the agent asks (`saveForm`, or
 * `save: true` on a write); `auto`, after every write that leaves the form valid, for a
 * document bound to a server-side draft. Explicit is the default: a record is edited, then
 * saved (`715eac0`: saving whenever the form was valid destroyed a draft).
 */
export const SAVE_MODES = /** @type {const} */(['explicit', 'auto'])

/** the core tools that write, which carry the save outcome */
const WRITE_TOOLS = ['setData', 'setFieldValue', 'editArray']

/**
 * @param {unknown} value
 * @returns {string}
 */
function abbreviate (value) {
  const text = JSON.stringify(value) ?? String(value)
  return text.length > 80 ? `${text.slice(0, 77)}...` : text
}

/**
 * @param {Array<{path: string, value: unknown}>} unpicked
 * @returns {string}
 */
function unpickedPhrase (unpicked) {
  const values = unpicked.map((u) => `${u.path} value ${abbreviate(u.value)}`)
  const named = values.length > 1 ? `${values.slice(0, -1).join(', ')} and ${values[values.length - 1]}` : values[0]
  return `${named} ${values.length > 1 ? 'were' : 'was'} not picked from the field's suggestions`
}

/**
 * How many changed paths a save answer names before it counts the rest. Ten hid three topics a
 * portal's save added ("… and 4 more"): the agent could not explain them, and the person
 * discarded the draft.
 */
const MAX_NAMED_PATHS = 40

/**
 * @param {unknown} data
 * @param {string} path - a JSON pointer
 * @returns {unknown}
 */
function valueAt (data, path) {
  /** @type {any} */
  let current = data
  for (const segment of path.split('/').slice(1)) current = current?.[segment]
  return current
}

/**
 * The document a save function returned as the copy the server stored: `{ data }` or
 * `{ data, version }`. Anything else, `{ version }` included, carries no document.
 * @param {unknown} result
 * @returns {{ data: unknown } | undefined}
 */
function serverCopyOf (result) {
  if (result === null || typeof result !== 'object' || Array.isArray(result) || !('data' in result)) return
  if (!Object.keys(result).every((key) => key === 'data' || key === 'version')) return
  return { data: /** @type {{ data: unknown }} */(result).data }
}

/**
 * JSON pointers to the values that differ between two documents, at the deepest level both
 * still hold an object or an array.
 * @param {unknown} sent
 * @param {unknown} stored
 * @param {string} [path]
 * @param {string[]} [paths]
 * @returns {string[]}
 */
function changedPaths (sent, stored, path = '', paths = []) {
  if (isDeepStrictEqual(sent, stored)) return paths
  const bothArrays = Array.isArray(sent) && Array.isArray(stored)
  const bothObjects = !!sent && !!stored && typeof sent === 'object' && typeof stored === 'object' &&
    !Array.isArray(sent) && !Array.isArray(stored)
  if (!bothArrays && !bothObjects) {
    paths.push(path || '/')
    return paths
  }
  const a = /** @type {Record<string, unknown>} */(sent)
  const b = /** @type {Record<string, unknown>} */(stored)
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    changedPaths(a[key], b[key], `${path}/${key}`, paths)
  }
  return paths
}

/**
 * @param {SaveOutcome} result
 * @param {string} prefix
 * @returns {string}
 */
function serverChangedPhrase (result, prefix) {
  const changed = result.serverChanged
  if (!changed?.length) return ''
  // with the value the server put there: a path alone does not say what was added
  const named = changed.slice(0, MAX_NAMED_PATHS).map((path) => {
    const value = valueAt(result.serverCopy, path)
    return `${path} ${value === undefined ? 'removed' : `= ${abbreviate(value)}`}`
  }).join(', ')
  const rest = changed.slice(MAX_NAMED_PATHS)
  const more = rest.length ? ` and ${rest.length} more under ${[...new Set(rest.map((path) => path.split('/').slice(0, 2).join('/')))].join(', ')}` : ''
  const after = result.serverCopyPending
    ? `; an edit made while it was being saved is kept, so the form does not show them: ${prefix}reloadForm reads the server's copy and discards that edit`
    : '; the form now holds the server\'s copy'
  return `; the server changed ${changed.length} field(s) while saving: ${named}${more}${after}`
}

/**
 * @param {SaveOutcome} result
 * @param {string} prefix - the tool name prefix
 * @returns {string}
 */
function savedLine (result, prefix) {
  const version = result.version === undefined ? '' : `, version ${String(result.version)}`
  return `saved${version}${emptiedPhrase(result)}${serverChangedPhrase(result, prefix)}`
}

/**
 * @param {{ emptied?: boolean, dropped?: boolean }} result
 * @returns {string}
 */
function emptiedPhrase (result) {
  if (!result.emptied) return ''
  const dropped = result.dropped ? '; an edit made while it was being saved was dropped with it, redo it on the new record' : ''
  return `; the form is empty again for a new record${dropped}`
}

/**
 * @param {any} result - an MCP tool result
 * @param {string[]} lines
 * @returns {any}
 */
function appendLines (result, lines) {
  if (!lines.length) return result
  const content = [...(result.content ?? [])]
  const last = content.length - 1
  if (last >= 0 && content[last].type === 'text') {
    content[last] = { ...content[last], text: `${content[last].text}\n${lines.join('\n')}` }
  } else {
    content.push({ type: 'text', text: lines.join('\n') })
  }
  return { ...result, content }
}

/**
 * @param {string} message
 * @param {string} code
 * @returns {Error & { code: string }}
 */
function sessionError (message, code) {
  const error = /** @type {Error & { code: string }} */(new Error(message))
  error.code = code
  return error
}

/**
 * @param {unknown} err
 * @returns {string}
 */
function message (err) {
  return err instanceof Error ? err.message : String(err)
}

/**
 * The baseline `modified` is computed against. A document that loads as `undefined` -
 * a record being created - gets `null`, because the state layer reports nothing as
 * modified while its baseline is `undefined`.
 * @param {unknown} data
 * @param {string} title
 * @returns {unknown}
 */
function baselineOf (data, title) {
  if (data === undefined) return null
  try {
    return structuredClone(data)
  } catch (err) {
    throw sessionError(`"${title}" could not be copied (${message(err)}): a session edits a plain JSON document`, 'document')
  }
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
const isPlainObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * The state nodes of a form by data path: several nodes share one (a section shows its parent's data).
 * @param {import('@json-layout/core').StateNode} root
 * @returns {Map<string, import('@json-layout/core').StateNode[]>}
 */
function nodesByDataPath (root) {
  /** @type {Map<string, import('@json-layout/core').StateNode[]>} */
  const map = new Map()
  /** @param {import('@json-layout/core').StateNode} node */
  const visit = (node) => {
    const list = map.get(node.dataPath)
    if (list) list.push(node)
    else map.set(node.dataPath, [node])
    for (const child of node.children ?? []) visit(child)
  }
  visit(root)
  return map
}

/**
 * Whether the load built `value` at `path` from static defaults only: a schema `default` or the
 * empty value of an always present property (`layout.defaultData`), with no const, and the same
 * for what an object or a list built so holds. A default computed by an expression is not.
 * @param {Map<string, import('@json-layout/core').StateNode[]>} nodes
 * @param {string} path
 * @param {unknown} value
 * @returns {boolean}
 */
function staticDefault (nodes, path, value) {
  const here = nodes.get(path) ?? []
  if (here.some((node) => node.layout.getConstData)) return false
  const defaulted = here.find((node) => node.layout.getDefaultData?.expr === 'layout.defaultData')
  const defaultData = defaulted?.layout.defaultData
  if (isPlainObject(value)) {
    if (!defaulted && !Object.keys(value).length) return false
    return Object.entries(value).every(([key, child]) =>
      (isPlainObject(defaultData) && isDeepStrictEqual(defaultData[key], child)) || staticDefault(nodes, `${path}/${key}`, child))
  }
  if (Array.isArray(value)) {
    if (!defaulted && !value.length) return false
    return value.every((item, i) =>
      (Array.isArray(defaultData) && isDeepStrictEqual(defaultData[i], item)) || staticDefault(nodes, `${path}/${i}`, item))
  }
  return !!defaulted && isDeepStrictEqual(defaultData, value)
}

/**
 * `raw` with only two changes taken from `loaded`, the same document once loaded in a form:
 * a property missing from `raw` that the load filled from static defaults, and a property of
 * the schema whose `raw` value is `[]` that the load dropped. Walks both together, through
 * objects and lists of the same length; anything else stays as `raw` has it.
 * @param {unknown} raw
 * @param {unknown} loaded
 * @param {Map<string, import('@json-layout/core').StateNode[]>} nodes - the loaded form's, by data path
 * @param {(string | number)[][]} [filled] - receives the keys filled from static defaults
 * @param {(string | number)[]} [keys] - where `raw` is
 * @returns {unknown}
 */
function overlayAdditive (raw, loaded, nodes, filled = [], keys = []) {
  const path = keys.map((k) => '/' + k).join('')
  if (Array.isArray(raw) && Array.isArray(loaded)) {
    if (raw.length !== loaded.length) return raw
    return raw.map((item, i) => overlayAdditive(item, loaded[i], nodes, filled, [...keys, i]))
  }
  if (!isPlainObject(raw) || !isPlainObject(loaded)) return raw
  /** @type {Record<string, unknown>} */
  const out = {}
  for (const [key, value] of Object.entries(raw)) {
    const childPath = `${path}/${key}`
    if (!(key in loaded)) {
      // an empty list the form drops, of a property it knows
      if (Array.isArray(value) && value.length === 0 && nodes.has(childPath)) continue
      out[key] = value
    } else {
      out[key] = overlayAdditive(value, loaded[key], nodes, filled, [...keys, key])
    }
  }
  for (const [key, value] of Object.entries(loaded)) {
    if (raw[key] === undefined && value !== undefined && staticDefault(nodes, `${path}/${key}`, value)) {
      out[key] = value
      filled.push([...keys, key])
    }
  }
  return out
}

/**
 * @param {unknown} value
 * @param {(string | number)[]} keys
 * @returns {{ found: boolean, value?: unknown }}
 */
function lookup (value, keys) {
  let current = value
  for (const key of keys) {
    if (Array.isArray(current) && typeof key === 'number' && key < current.length) current = current[key]
    else if (isPlainObject(current) && typeof key === 'string' && key in current) current = current[key]
    else return { found: false }
  }
  return { found: true, value: current }
}

/** @param {(string | number)[]} keys */
const pointer = (keys) => keys.map((k) => '/' + String(k).replaceAll('~', '~0').replaceAll('/', '~1')).join('')

/**
 * One resource being edited by an agent: the compiled layout, the live state tree and
 * the tools over it, plus the load/save functions that turn it into real work.
 */
export class FormSession {
  /** @type {SessionSpec} */
  _spec

  /** @type {StatefulLayout | undefined} */
  _layout

  /** @type {WebMCP | undefined} */
  _webmcp

  /** @type {unknown} */
  _version

  /** @type {SessionStatus} */
  _status = 'closed'

  /** @type {Promise<FormSession> | undefined} */
  _openPromise

  /** @type {Promise<{ version: unknown }> | undefined} */
  _savePromise

  /**
   * Bumped by every `close`, so a load still in flight knows the session it was loading
   * for is gone and drops what it loaded instead of installing it.
   * @type {number}
   */
  _generation = 0

  /** @type {FormTool[] | undefined} */
  _tools

  /** unique to this instance, so two sessions never share a revision */
  _instanceId = randomUUID()

  /** bumped by every change of the data or of the server copy */
  _changes = 0

  /** the data and server copy objects at the last bump: another one is a change the counter missed */
  /** @type {unknown} */
  _seenData
  /** @type {unknown} */
  _seenSaved

  /**
   * The session's calls that change it (writes, saveForm, reloadForm), one at a time: a write
   * that awaits between its apply and its save (core checks a referential value with a request)
   * must not let another write land in what it stores.
   * @type {Promise<unknown>}
   */
  _chain = Promise.resolve()

  /** @type {import('@json-layout/core').CompiledLayout | undefined} */
  _compiled

  /**
   * The version the load reported, given back to the form a create session empties.
   * @type {unknown}
   */
  _loadedVersion

  /**
   * Whether this session creates records: it loaded no document, so a successful save
   * empties the form for the next one.
   * @type {boolean}
   */
  _creating = false

  /**
   * In auto mode, the latest valid document waiting for the save in flight to settle, and
   * the save that will persist it: writes landing during a save coalesce into one.
   * @type {{ snapshot: unknown, promise: Promise<SaveOutcome> } | undefined}
   */
  _queuedSave

  /**
   * The core tools of the current WebMCP, by name. Rebuilt by every open; the facades in
   * `_tools` look their target up here at call time.
   * @type {Map<string, any> | undefined}
   */
  _coreTools

  /**
   * @param {SessionSpec} spec
   */
  constructor (spec) {
    if (!spec || (spec.load !== undefined && typeof spec.load !== 'function')) {
      throw new Error('a session\'s load must be a function, or absent for a session that creates records')
    }
    if (spec.saveMode !== undefined && !SAVE_MODES.includes(spec.saveMode)) {
      throw new Error(`unknown save mode "${String(spec.saveMode)}": one of ${SAVE_MODES.join(', ')}`)
    }
    if (spec.saveMode === 'auto' && typeof spec.save !== 'function') {
      throw new Error('auto-save needs a save function')
    }
    if (spec.saveMode === 'auto' && !spec.load) {
      throw new Error('auto-save needs a loaded document: a session that creates records saves explicitly')
    }
    if (!spec.layout && typeof spec.schema !== 'function') {
      throw new Error('a session needs either a compiled layout or a schema function')
    }
    this._spec = spec
  }

  /** @returns {string} */
  get title () { return this._spec.title }

  /** @returns {SessionStatus} */
  get status () { return this._status }

  /** @returns {'explicit' | 'auto'} */
  get saveMode () { return this._spec.saveMode ?? 'explicit' }

  /** @returns {unknown} */
  get version () { return this._version }

  /**
   * An opaque token of the session's state: it changes with every write, reload and completed
   * save, never with a read or a preview. A call that can store, given the revision its preview
   * was computed on, is refused when the session has changed since.
   * @returns {string}
   */
  get revision () {
    // a change made outside the session's calls (core filling a list from a request) counts too
    const layout = this._layout
    if (layout && (layout.data !== this._seenData || layout.savedData !== this._seenSaved)) this._bump()
    return `${this._instanceId}:${this._changes}`
  }

  /** Records a change of the data or of the server copy. */
  _bump () {
    this._changes += 1
    this._seenData = this._layout?.data
    this._seenSaved = this._layout?.savedData
  }

  /**
   * Runs `fn` after every call queued before it; a refused or failed call does not hold the next.
   * @template T
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  _serial (fn) {
    const run = this._chain.then(fn)
    this._chain = run.then(() => {}, () => {})
    return run
  }

  /** @returns {boolean} */
  get isOpen () { return !!this._layout }

  /** @returns {StatefulLayout | undefined} */
  get layout () { return this._layout }

  /** @returns {unknown} */
  get data () { return this._layout?.data }

  /** @returns {boolean} */
  get valid () { return this._layout ? this._layout.valid : false }

  /**
   * Whether the document differs from what the last load or save established.
   * @returns {boolean}
   */
  get modified () { return this._layout ? this._layout.modified : false }

  /**
   * Load the resource and build the form. Idempotent, and concurrent calls share one
   * load. Returns this, so `await session.open()` can be chained.
   * @returns {Promise<FormSession>}
   */
  async open () {
    if (this._layout) return this
    if (!this._openPromise) {
      this._status = 'opening'
      const opening = this._open(this._generation).finally(() => {
        // a close during the load already dropped it and may have started another one
        if (this._openPromise === opening) this._openPromise = undefined
      })
      this._openPromise = opening
    }
    return this._openPromise
  }

  /**
   * Drop local changes and load again. Use after a save conflict.
   * @returns {Promise<FormSession>}
   */
  async reload () {
    this.close()
    return this.open()
  }

  /**
   * Drop local changes without loading. The next `open` loads again.
   */
  discard () {
    this.close()
  }

  /**
   * Persist the document through the consumer's save function. Refuses an invalid
   * document unless the consumer opted into `allowInvalid`. A consumer throw carrying
   * `status: 409` or `code: 'conflict'` marks the session stale and is reported as a
   * conflict; every other failure marks it errored. `emptied` says a session creating
   * records emptied its form for the next one, `dropped` that an edit landed during the save
   * was emptied with it.
   * @param {{ allowInvalid?: boolean }} [options]
   * @returns {Promise<SaveOutcome>}
   */
  async save (options = {}) {
    this._assertCanSave(options)
    const layout = /** @type {StatefulLayout} */(this._layout)

    // the document as it stands now, not as it stands when the consumer comes back: an
    // edit that lands while the save is in flight is not part of what was persisted
    return this._startSave(layout, layout.data)
  }

  /**
   * Throw what `save` throws before it calls the consumer.
   * @param {{ allowInvalid?: boolean }} [options]
   */
  _assertCanSave (options = {}) {
    if (!this._layout) throw sessionError(`"${this.title}" is not open`, 'closed')
    if (typeof this._spec.save !== 'function') {
      throw sessionError(`"${this.title}" is read-only: no save function was provided`, 'readonly')
    }
    if (this._savePromise) {
      throw sessionError(`"${this.title}" is already being saved: wait for that save to report before starting another`, 'saving')
    }
    const allowInvalid = options.allowInvalid ?? this._spec.allowInvalid ?? false
    if (!this.valid && !allowInvalid) {
      throw sessionError(`"${this.title}" is not valid: fix the reported errors, or allow invalid saves`, 'invalid')
    }
    // a person on screen can only pick a listed option: a value no suggestion listed is never saved,
    // whatever the call (an explicit save, saveForm, its preview), allowInvalid or not
    const unpicked = this._webmcp?.unpickedValues() ?? []
    if (unpicked.length) {
      throw sessionError(`"${this.title}" not saved: ${unpickedPhrase(unpicked)}; pick them with ${this._spec.prefixName ?? ''}getFieldSuggestions`, 'unpicked')
    }
  }

  /**
   * @param {StatefulLayout} layout
   * @param {unknown} snapshot
   * @returns {Promise<SaveOutcome>}
   */
  async _startSave (layout, snapshot) {
    this._status = 'saving'
    const saving = this._save(layout, snapshot, this._generation)
    this._savePromise = saving
    try {
      return await saving
    } finally {
      if (this._savePromise === saving) this._savePromise = undefined
    }
  }

  /**
   * Auto mode: persist the document as it now stands. A save in flight is never overlapped:
   * the document waits for it, and the writes landing meanwhile share one save of the last
   * of them.
   * @returns {Promise<SaveOutcome>}
   */
  _autoSave () {
    const layout = /** @type {StatefulLayout} */(this._layout)
    const snapshot = layout.data
    // the queue first: between a save settling and the queued one starting there is a tick
    // with no save in flight, and a write starting its own save there would overlap the
    // queued one, which could then persist older data last
    if (this._queuedSave) {
      this._queuedSave.snapshot = snapshot
      return this._queuedSave.promise
    }
    if (!this._savePromise) return this._startSave(layout, snapshot)
    const generation = this._generation
    /** @type {{ snapshot: unknown, promise: Promise<SaveOutcome> }} */
    const queued = {
      snapshot,
      promise: this._savePromise.catch(() => {}).then(() => {
        if (this._queuedSave === queued) this._queuedSave = undefined
        if (generation !== this._generation || layout !== this._layout) {
          throw sessionError(`"${this.title}" was closed before this edit was saved`, 'closed')
        }
        return this._startSave(layout, queued.snapshot)
      })
    }
    this._queuedSave = queued
    return queued.promise
  }

  /**
   * @param {StatefulLayout} layout - the layout the save was started from
   * @param {unknown} snapshot - the document handed to the consumer
   * @param {number} generation - the session generation the save was started in
   * @returns {Promise<SaveOutcome>}
   */
  async _save (layout, snapshot, generation) {
    /** @param {SessionStatus} status */
    const setStatus = (status) => {
      // a close or reload during the save left this one talking about a form that is gone
      if (generation === this._generation) this._status = status
    }
    try {
      const result = await /** @type {(data: unknown, context: SaveContext) => unknown} */(this._spec.save)(snapshot, {
        version: this._version,
        base: layout.savedData
      })
      if (result !== null && typeof result === 'object' && 'version' in result) {
        this._version = /** @type {{ version: unknown }} */(result).version
      } else {
        // the consumer persisted the document but reported no new version: keeping the
        // one loaded would make every later save conflict against a version the source
        // has moved past, so forget it rather than send a stale precondition
        this._version = undefined
      }
      // A consumer that returns the stored document says what the source holds: a server
      // that derives fields on save (portals derives theme.colors from the assisted-mode
      // colours) would otherwise leave the form showing values the source no longer has,
      // and nothing would tell the agent to reload.
      const serverCopy = serverCopyOf(result)
      const stored = serverCopy ? serverCopy.data : snapshot
      // what the source now holds is the baseline; this clears the modified markers
      layout.savedData = stored
      // the server copy moved: a call reviewed against the old one is stale
      if (generation === this._generation && layout === this._layout) this._bump()
      setStatus('ready')
      if (generation !== this._generation || layout !== this._layout) return { version: this._version }
      // a record being created is done: the next one starts from an empty form, without
      // the lists and picks of this one. Even when an edit landed during the save: kept, it
      // would sit on a record already created, and the next save would create a duplicate.
      if (this._creating) {
        const version = this._version
        const dropped = !isDeepStrictEqual(layout.data, snapshot)
        const previous = this._webmcp
        this._install(/** @type {import('@json-layout/core').CompiledLayout} */(this._compiled), undefined)
        // what was offered stays offered: the next record picks from the same lists
        if (previous) this._webmcp?.inheritOffered(previous)
        this._version = this._loadedVersion
        return { version, emptied: true, ...(dropped ? { dropped } : {}) }
      }
      const serverChanged = serverCopy ? changedPaths(snapshot, serverCopy.data) : []
      if (serverChanged.length && isDeepStrictEqual(layout.data, snapshot)) {
        layout.data = structuredClone(serverCopy?.data)
        // a value the server set counts as loaded, the agent did not type it
        this._webmcp?.resetBaseline(serverCopy?.data)
        return { version: this._version, serverChanged, serverCopy: serverCopy?.data }
      }
      // what was saved counts as loaded: a value saved despite the warning does not hold
      // every later save
      this._webmcp?.resetBaseline(snapshot)
      // an edit landed during the save: replacing the data would lose it, so the form keeps
      // it and the answer says where the server's copy is
      if (serverChanged.length) return { version: this._version, serverChanged, serverCopy: serverCopy?.data, serverCopyPending: true }
      return { version: this._version }
    } catch (/** @type {any} */err) {
      if (err?.status === 409 || err?.code === 'conflict') {
        setStatus('stale')
        const conflict = /** @type {Error & { code: string, cause: unknown }} */(
          sessionError(`"${this.title}" changed on the server since it was loaded (${message(err)}): reload to get the server's copy and re-apply your changes`, 'conflict')
        )
        conflict.cause = err
        throw conflict
      }
      setStatus('error')
      throw err
    }
  }

  /**
   * Forget the form. The session can be opened again, which loads afresh.
   */
  close () {
    this._generation += 1
    this._bump()
    this._openPromise = undefined
    // a save still in flight was for the form being dropped: it settles on its own, and
    // must not hold back a save on the form that replaces it
    this._savePromise = undefined
    this._queuedSave = undefined
    this._layout = undefined
    this._webmcp = undefined
    this._coreTools = undefined
    this._version = undefined
    this._status = 'closed'
  }

  /**
   * The tools over this session: core's six, plus `saveForm` and `reloadForm`. Names
   * carry the session's `prefixName`; execution results are MCP-shaped, so a consumer
   * hands them to whatever server SDK it uses.
   *
   * The same descriptors are returned for the life of the session, and they follow it
   * across a reload: a consumer registers them once, the way an MCP server does.
   * @returns {FormTool[]}
   */
  getTools () {
    if (!this._layout || !this._webmcp) {
      throw sessionError('open the session before asking for its tools', 'closed')
    }
    this._tools = this._tools ?? this._buildTools()
    return this._tools
  }

  /**
   * The fill-form skill of this session's form: the core guide to the tools, the "About
   * this …" section of the schema's agent guide, and how a session persists its document.
   * A server publishes it next to the tools (openapi-mcp serves it as the MCP skill of an
   * editor group), as a page publishes its form's skill beside its tools.
   * @returns {string}
   */
  getSkill () {
    if (!this._layout) {
      throw sessionError('open the session before asking for its skill', 'closed')
    }
    const prefix = this._spec.prefixName ?? ''
    const skill = generateSkill(this.title, prefix, { guide: this._layout.compiledLayout.agentGuide, screen: false })
    const reload = `${prefix}reloadForm discards local changes and reloads the document from its source; use it after a version conflict.`
    if (this.saveMode === 'auto') {
      return `${skill.trimEnd()}

## Saving

Your edits are saved as they go: every write that leaves the form valid persists the whole document, a write that leaves it invalid stays in this session until a later one makes it valid. ${reload}
`
    }
    if (typeof this._spec.save !== 'function') {
      return `${skill.trimEnd()}

## Saving

This document is read-only here: your edits stay in this session and ${prefix}saveForm refuses. ${reload}
`
    }
    return `${skill.trimEnd()}

## Saving

Your edits stay in this session until you save them: pass save: true to ${prefix}setData, ${prefix}setFieldValue or ${prefix}editArray to save with the write, or call ${prefix}saveForm. A save persists the whole document and is refused while the form is invalid or a list field holds a value not picked from its suggestions; the call then answers an error starting with the not saved line, and its edits stay in the session. ${reload}
`
  }

  /**
   * @returns {FormTool[]}
   */
  _buildTools () {
    const prefix = this._spec.prefixName ?? ''
    const title = this.title
    // Facades over core's tools rather than the descriptors themselves: `reload` builds a
    // new layout and a new WebMCP under the session, and a descriptor bound to the old one
    // would keep editing a form nobody reads any more.
    const auto = this.saveMode === 'auto'
    const canSave = typeof this._spec.save === 'function'
    const writeTools = new Set(WRITE_TOOLS.map((name) => `${prefix}${name}`))
    const coreTools = /** @type {FormTool[]} */(/** @type {WebMCP} */(this._webmcp).getTools().map((tool) => {
      const writes = writeTools.has(tool.name)
      /** @type {any} */
      const inputSchema = tool.inputSchema
      return {
        name: tool.name,
        description: tool.description,
        inputSchema: writes && canSave && !auto
          ? {
              ...inputSchema,
              properties: {
                ...inputSchema?.properties,
                save: { type: 'boolean', description: 'Save the form after this write, when the write leaves it valid (default false).' }
              }
            }
          : inputSchema,
        execute: async (/** @type {any} */ args, /** @type {CallOptions} */ options = {}) => {
          const notOpen = () => ({ content: [{ type: 'text', text: `Error: "${title}" is not open` }], isError: true })
          if (!writes) {
            const current = this._coreTools?.get(tool.name)
            return current ? current.execute(args) : notOpen()
          }
          // a stray `save` is stripped on a session that does not offer it too
          const { save, ...rest } = args ?? {}
          const requested = save === true || save === 'true'
          // One write at a time, from the revision check to the save's snapshot: a write that
          // can store stores the state its preview was computed on, nothing landed since.
          const { result, saving } = await this._serial(async () => {
            // looked up in turn: a reload queued before this write replaced the form's tools
            const current = this._coreTools?.get(tool.name)
            if (!current) return { result: notOpen() }
            if (canSave && (requested || auto) && this._isStale(options)) return { result: staleResult() }
            this._bump()
            /** @type {any} */
            let result
            try {
              result = await current.execute(args ? rest : args)
            } finally {
              this._bump()
            }
            if (result?.isError || !canSave) return { result }
            // started here, so its snapshot is taken in turn; awaited out of turn
            return { result, saving: this._afterWrite(requested) }
          })
          if (!saving) return result
          const { lines, held } = await saving
          // a held save leads and is an error: a batch of calls reads a soft last line as done
          return held ? { ...result, content: [{ type: 'text', text: lines.join('\n') }, ...(result.content ?? [])], isError: true } : appendLines(result, lines)
        }
      }
    }))
    return [
      ...coreTools,
      ...(auto
        ? []
        : [{
            name: `${prefix}saveForm`,
            description: `Save the "${title}" form: persist the data currently in it through the session's save function. Refuses while the form is invalid. On a version conflict, reload first.`,
            inputSchema: { type: 'object', properties: {} },
            execute: async (/** @type {any} */ _args, /** @type {CallOptions} */ options = {}) => {
              // in turn with the writes, up to the save's snapshot
              const turn = await this._serial(async () => {
                if (this._isStale(options)) return { refused: staleResult() }
                const saving = this.save()
                // awaited below, once out of turn
                saving.catch(() => {})
                return { saving }
              })
              if ('refused' in turn) return turn.refused
              try {
                const result = await turn.saving
                const suffix = result.version === undefined ? '' : ` (version ${String(result.version)})`
                return { content: [{ type: 'text', text: `Saved "${title}"${suffix}${emptiedPhrase(result)}${serverChangedPhrase(result, prefix)}.` }] }
              } catch (err) {
                return { content: [{ type: 'text', text: `Error: ${message(err)}` }], isError: true }
              }
            }
          }]),
      {
        name: `${prefix}reloadForm`,
        description: `Reload the "${title}" form from its source, discarding local changes. Use it to resolve a save conflict.`,
        inputSchema: { type: 'object', properties: {} },
        execute: async () => {
          try {
            // in turn with the writes: a write must not land in a form being replaced
            await this._serial(() => this.reload())
            return { content: [{ type: 'text', text: `Reloaded "${title}" from its source; local changes were discarded.` }] }
          } catch (err) {
            return { content: [{ type: 'text', text: `Error: ${message(err)}` }], isError: true }
          }
        }
      }
    ]
  }

  /**
   * Whether a call carries a revision other than the session's. A call without one is never stale.
   * @param {CallOptions} [options]
   * @returns {boolean}
   */
  _isStale (options) {
    return typeof options?.revision === 'string' && options.revision !== this.revision
  }

  /**
   * What a write adds to its answer about saving: in explicit mode, only when it asked for
   * a save; in auto mode, always.
   * @param {boolean} requested - the write passed `save: true`
   * @returns {Promise<{ lines: string[], held: boolean }>} `held`: the write asked for a save that was refused
   */
  async _afterWrite (requested) {
    const prefix = this._spec.prefixName ?? ''
    if (this.saveMode === 'auto') {
      // allowInvalid is not read here: auto mode persists only what leaves the form valid
      if (!this.valid) return { lines: ['not saved yet: the form is invalid'], held: false }
      try {
        return { lines: [savedLine(await this._autoSave(), prefix)], held: false }
      } catch (err) {
        return { lines: [`not saved: ${message(err)}`], held: false }
      }
    }
    if (!requested) {
      // "form is valid" alone read as done: an agent told the person a button was added to
      // the draft that nothing had saved
      return { lines: this.modified ? [`not saved: your edits stay in this session until you save them (save: true on a write, or ${prefix}saveForm)`] : [], held: false }
    }
    const allowInvalid = this._spec.allowInvalid ?? false
    // the write's answer above lists the errors
    if (!this.valid && !allowInvalid) return { lines: ['not saved: the form is invalid, see the errors below'], held: true }
    // only listed values are saved, as on screen (saveForm refuses them too, in _assertCanSave)
    const unpicked = this._webmcp?.unpickedValues() ?? []
    if (unpicked.length) {
      return { lines: [`not saved: ${unpickedPhrase(unpicked)}; pick them with ${prefix}getFieldSuggestions`], held: true }
    }
    try {
      return { lines: [savedLine(await this.save(), prefix)], held: false }
    } catch (err) {
      return { lines: [`not saved: ${message(err)}`], held: true }
    }
  }

  /**
   * Build the form over a document, with fresh tools state (suggestions, picks).
   * @param {import('@json-layout/core').CompiledLayout} compiled
   * @param {unknown} data
   */
  _install (compiled, data) {
    const mainTree = compiled.skeletonTrees[compiled.mainTree]
    const baseline = baselineOf(data, this.title)
    this._layout = new StatefulLayout(compiled, mainTree, this._layoutOptions(), data, baseline)
    this._bump()
    this._webmcp = this._buildWebMcp(this._layout)
    this._coreTools = new Map(this._webmcp.getTools().map((tool) => [tool.name, tool]))
  }

  /**
   * Server-side there is no typing to debounce, and input is the only arrival mode.
   * @returns {Partial<import('@json-layout/core/state').StatefulLayoutOptions>}
   */
  _layoutOptions () {
    return { validateOn: 'input', debounceInputMs: 0, ...this._spec.options }
  }

  /**
   * @param {StatefulLayout} layout
   * @returns {WebMCP}
   */
  _buildWebMcp (layout) {
    return new WebMCP(layout, {
      dataTitle: this.title,
      prefixName: this._spec.prefixName,
      // edited server-side: there is no person's screen with tabs to open
      screen: false
    })
  }

  /**
   * What a call of one of the session's tools would change, without making it: the session's
   * data, its suggestions and picks, and the source stay as they are. A write runs on a
   * throwaway form over a copy of the data; `saveForm` and `reloadForm` are read off the
   * session and the source. A write that would save is measured against the last server copy,
   * and `unsavedIncluded` says the session held edits that the save would carry along.
   * The throwaway form starts from a copy of the session's memory (suggestions offered, what
   * counts as loaded), so a call by `suggestionIndex` previews as it would run.
   * @param {string} toolName - the session's tool name, prefix included
   * @param {Record<string, unknown>} [args] - the arguments the real call would get
   * @returns {Promise<FormPreview>}
   */
  async preview (toolName, args = {}) {
    if (!this._layout || !this._compiled || !this._webmcp) throw sessionError(`"${this.title}" is not open`, 'closed')
    const prefix = this._spec.prefixName ?? ''
    if (!this.getTools().some((tool) => tool.name === toolName)) {
      throw sessionError(`"${this.title}" has no tool "${toolName}"`, 'tool')
    }
    const name = toolName.slice(prefix.length)
    const layout = this._layout
    // the state the preview is computed on, read at once: the awaits below may see it change
    const revision = this.revision
    const data = structuredClone(layout.data)
    // the server copy, with only the defaults the form adds on load and the empty lists it drops
    // taken as the form holds them: anything else the load stripped is a change the save makes
    const overlay = layout.savedData === undefined ? undefined : this._overlay(layout.savedData)
    const savedData = overlay?.value
    const modified = !isDeepStrictEqual(savedData, data)
    /**
     * The static defaults hidden in `before` that storing `after` would write for the first time:
     * those still holding that value in `after` (a call changing one shows it as a change).
     * @param {unknown} after
     */
    const defaultsStored = (after) => (overlay?.filled ?? [])
      .filter((keys) => {
        const stored = lookup(after, keys)
        return stored.found && isDeepStrictEqual(stored.value, lookup(savedData, keys).value)
      })
      .map(pointer)
    if (name === 'saveForm') {
      // the real call would refuse: say so rather than describe a save that does not happen
      this._assertCanSave()
      return { before: savedData, after: data, saves: true, unsavedIncluded: modified, defaultsStored: defaultsStored(data), revision }
    }
    if (name === 'reloadForm') {
      const loaded = this._spec.load ? unwrapEnvelope(await this._spec.load(), 'data').value : undefined
      // the data the session holds after the reload: the reloaded copy in a form built as the
      // reload builds it, so the fills on both sides are the same and only what it drops differs
      const after = loaded === undefined ? undefined : this.asLoaded(loaded)
      return { before: data, after, saves: false, unsavedIncluded: false, defaultsStored: [], revision }
    }
    if (!WRITE_TOOLS.includes(name)) {
      throw sessionError(`"${toolName}" does not change the form: nothing to preview`, 'tool')
    }

    const { save, ...rest } = args
    const mainTree = this._compiled.skeletonTrees[this._compiled.mainTree]
    const before = structuredClone(data)
    const throwaway = new StatefulLayout(this._compiled, mainTree, this._layoutOptions(), data, baselineOf(data, this.title))
    const webmcp = this._buildWebMcp(throwaway)
    // judges the write as the real form would: what counts as loaded, the suggestions offered
    webmcp.inheritMemory(this._webmcp)
    const tool = webmcp.getTools().find((t) => t.name === toolName)
    const result = await /** @type {any} */(tool).execute(structuredClone(rest))
    if (result?.isError) {
      throw sessionError((result.content ?? []).map((/** @type {any} */ part) => part.text).join(''), 'tool')
    }

    const saves = this._wouldSave(throwaway, webmcp, save === true || save === 'true')
    const after = structuredClone(throwaway.data)
    return {
      before: saves ? savedData : before,
      after,
      saves,
      unsavedIncluded: saves && modified,
      // listed whether or not the call saves now: an auto-save session, or a save asked on a form
      // invalid at preview time, may still store it
      defaultsStored: defaultsStored(after),
      revision
    }
  }

  /**
   * A document with only the two changes loading it in this session's form makes that a save
   * does not need to show: a missing property the form fills with its schema's static default
   * (a `default`, or the empty value of an always present property), and an empty list the
   * form drops under a property of the schema. Everything else the load would add, remove or
   * rewrite (a default computed by an expression, a const, a property the schema does not
   * allow, a read-only one, an inactive branch's, an empty string, an empty object, a null, an
   * empty string replaced by a default) stays as it is, so a save that stores it shows it.
   * Computed on a throwaway form: the session is left as it is.
   * @param {unknown} value
   * @returns {unknown}
   */
  normalizeAdditive (value) {
    return this._overlay(value).value
  }

  /**
   * A document as this session's form holds it once loaded, every fill included (defaults,
   * computed defaults, consts) and everything the load strips removed: what `reloadForm` would
   * leave in the session for this copy. Built synchronously, as a load installs its form:
   * items a list fetches afterwards are not waited for, nor are they by a reload.
   * @param {unknown} value
   * @returns {unknown}
   */
  asLoaded (value) {
    return structuredClone(this._throwawayOf(value).data)
  }

  /**
   * A form over a copy of `value`, as a load builds it; the session is left as it is.
   * @param {unknown} value
   * @returns {StatefulLayout}
   */
  _throwawayOf (value) {
    if (!this._compiled) throw sessionError(`"${this.title}" is not open`, 'closed')
    const mainTree = this._compiled.skeletonTrees[this._compiled.mainTree]
    const copy = structuredClone(value)
    return new StatefulLayout(this._compiled, mainTree, this._layoutOptions(), copy, baselineOf(copy, this.title))
  }

  /**
   * normalizeAdditive's result, and where it filled static defaults the value lacked.
   * @param {unknown} value
   * @returns {{ value: unknown, filled: (string | number)[][] }}
   */
  _overlay (value) {
    const throwaway = this._throwawayOf(value)
    /** @type {(string | number)[][]} */
    const filled = []
    const overlaid = overlayAdditive(structuredClone(value), structuredClone(throwaway.data), nodesByDataPath(throwaway.stateTree.root), filled)
    return { value: overlaid, filled }
  }

  /**
   * Whether a write that left the form as `layout` would save, as `_afterWrite` decides.
   * @param {StatefulLayout} layout - the form once the write ran
   * @param {WebMCP} webmcp - its tools
   * @param {boolean} requested - the write passed `save: true`
   * @returns {boolean}
   */
  _wouldSave (layout, webmcp, requested) {
    if (typeof this._spec.save !== 'function') return false
    if (this.saveMode === 'auto') return layout.valid
    if (!requested || this._savePromise) return false
    if (!layout.valid && !(this._spec.allowInvalid ?? false)) return false
    return webmcp.unpickedValues().length === 0
  }

  /**
   * @param {number} generation - the session generation this load was started in
   * @returns {Promise<FormSession>}
   */
  async _open (generation) {
    try {
      const compiled = await resolveCompiledLayout(this._spec)
      const mainTree = compiled.skeletonTrees[compiled.mainTree]
      if (!mainTree) {
        throw new Error(`main skeleton tree "${compiled.mainTree}" not found in the compiled layout`)
      }
      const { value: data, version } = this._spec.load
        ? unwrapEnvelope(await this._spec.load(), 'data')
        : { value: undefined, version: undefined }
      if (data === undefined && this.saveMode === 'auto') {
        throw sessionError(`"${this.title}" loaded no document: auto-save needs one, a session that creates records saves explicitly`, 'document')
      }
      baselineOf(data, this.title)
      // closed while this was loading: whoever closed it wants nothing installed
      if (generation !== this._generation) return this
      this._version = version
      this._loadedVersion = version
      this._creating = data === undefined
      this._compiled = compiled
      this._install(compiled, data)
      this._status = 'ready'
      return this
    } catch (err) {
      if (generation === this._generation) this._status = 'error'
      throw err
    }
  }
}

/**
 * @param {SessionSpec} spec
 * @returns {FormSession}
 */
export function createFormSession (spec) {
  return new FormSession(spec)
}
