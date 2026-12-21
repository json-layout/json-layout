# @json-layout/agents

Server-side form sessions: an agent loads a schematized JSON document, edits it through the
json-layout form tools, and saves it. The consumer supplies the I/O (`load`, `save`, `schema`);
the session supplies the form. The tools themselves are described in
[`core/src/webmcp/README.md`](../core/src/webmcp/README.md).

```js
import { createFormSession } from '@json-layout/agents'

const session = createFormSession({ title: 'portal page', load, save, schema })
```

## Tools

The six form tools of core, plus `saveForm` and `reloadForm` (`reloadForm` drops local changes
and loads again, to resolve a save conflict).

## Saving

`saveMode` is one of `SAVE_MODES`:

- `explicit` (default): the document is saved by `saveForm`, or by a write that passes
  `save: true` (`setData`, `setFieldValue`, `editArray`). A save is refused while the form is
  invalid or while a list field holds a value that was not picked from its suggestions, as a
  person on screen can only pick a listed option; such a held save answers an error (`isError`,
  the `not saved` line first, the edits kept in the session), `saveForm` included.
- `auto`: every write that leaves the form valid saves the whole document. A write that
  leaves it invalid stays in the session until a later one makes it valid. There is no
  `saveForm`. Saves never overlap: writes landing during a save share one save of the last
  valid document. For a document bound to a server-side draft, so it needs a `save` function
  and a loaded document.

A session without `save` is read-only.

## The server's copy

`save` may return `{ version }`, or the document as the source stored it: `{ data, version }`
or `{ data }`. Return the stored document when the server changes fields on save (derived
values, normalization). The form then holds the server's copy, and the save answer names
the paths that changed (`the server changed 2 field(s) while saving: /theme/colors/primary,
…`), so `getData` never shows values the source no longer has. If an edit landed while the
save was in flight, the form keeps that edit, and the answer names the changed paths and
points to `reloadForm`. Return the document only when it is the document: an
acknowledgement or a wrapped response is not.

## Previewing a call

`await session.preview(toolName, args)` says what a call of one of the session's write tools
(`setFieldValue`, `setData`, `editArray`) or of `saveForm` / `reloadForm` would change, without
making it: the session's data, suggestions and picks, and the source, stay as they are. The
name is the session's tool name, prefix included. It returns
`{ before, after, saves, unsavedIncluded, revision, defaultsStored }` (the last two described below) and throws for an unknown or read-only tool, and
with the tool's own text when the tool would answer an error.

| Tool | `before` | `after` | `saves` |
| --- | --- | --- | --- |
| `setFieldValue`, `setData`, `editArray` | session data | data once the tool ran on a throwaway form | whether the real call would save: `save` asked (always, in `auto`) and the real call would not answer "not saved" |
| `saveForm` | last server copy | session data | `true`; throws what the real call would refuse (read-only session, invalid form) |
| `reloadForm` | session data | a fresh `load()` in a form built as the reload builds it (`asLoaded`) | `false` |

The result also carries `revision`, the session's `revision` the preview was computed on: an opaque
token, unique to the session instance, that changes with every write, reload and completed save,
and with any change of the form's data made outside the tools (a list the form fills from a
request), never with a read or a preview. The session runs its writes, `saveForm` and
`reloadForm` one at a time, from the revision check to the save's snapshot: a write landing while
another waits on a request (a referential value being checked) runs after it, and is not in what
it stores. That holds in `explicit` save mode. In `auto` mode the writes landing during a save
coalesce into one queued save of the last of them, so a reviewed write and a later write without a
revision can share a save. Give it back with the call the preview approved:
`tool.execute(args, { revision })`. A call that can store (`save` asked, `saveForm`, any write of
an auto-save session) whose revision is not the session's is refused with nothing applied,
`the form changed since this call was reviewed; call it again` (`STALE_REVISION`); a draft write
runs whatever its revision, and a call without one runs as before.

When a call would save (`saveForm`, or a write that saves), `before` is the last server copy
instead of the session data, and `unsavedIncluded` says the session held changes not saved yet,
which the save carries along. Exactly two changes the form makes when it loads a document are
hidden, `session.normalizeAdditive(value)`: a missing property it fills with its schema's static
default (a `default`, or the empty value of an always present property, and objects built only
from those), and an empty list it drops under a property of the schema. Anything else the load
added, removed or rewrote (a default computed by an expression, a const, a property the schema
does not allow, a read-only one, an inactive branch's, an empty string, an empty object, a null,
an empty string replaced by a default) is in the change, since the save stores the form's copy.
The hidden defaults are still stored by the save: `defaultsStored` lists them (JSON pointers of
the keys the server copy lacks and the call's `after` holds with that default), for `saveForm`
and every write (an auto-save session, or a save asked on a form invalid at preview time, may
still store it); it is empty for `reloadForm`. The paths are read at the indexes of `after`: a
call that moves list items lists a default at the item's new index.
`session.asLoaded(value)` gives a document as a load leaves it in the session, every fill
included: the `after` of a `reloadForm` preview, built synchronously like a load (items a list
fetches afterwards are waited for by neither).
The throwaway form starts from a copy of the session's suggestions and of what counts as
loaded, so a call by `suggestionIndex` previews as it would run.

## Creating records

A session with no `load`, or whose `load` returns no document, creates records. After each
successful save its form is empty again for the next record, `session.data` is empty, and the
answer says so. An edit made while the save was in flight is dropped with the old form, and
the answer says that too. `auto` is refused on such a session: it would save a half-written
record, so it saves explicitly.
