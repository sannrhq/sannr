# Portable saved requests

A saved request is a shared recipe, with typed runtime bindings and an explicit
stack/environment. Saving, opening, listing and reopening history do not send
anything. Sending calls the existing request engine with current configuration,
credentials and production policy. Each run that reaches the engine has a new
execution identity; HTTP dispatch records a new private run receipt when local
evidence storage is available. Input preflight refusals do not create a run
receipt. Historical permission does not transfer.

Requests live in `.sannr/requests/<folder>/<name>.json`. Folders are directories;
names use letters, digits, dash and underscore. These files are separate from
saved suites. An assertion-free request reports its HTTP outcome and
`assertions: null`, with `saved_request.assertions: "not_run"`. It is an
observation, never a passed test or a verified integration. Existing suites keep
their assertion requirement.

## Headless commands

```sh
sannr saved list --stack orders --env local
sannr saved show orders/lookup
sannr saved create --file request.json
sannr saved edit orders/lookup --file edited-request.json
sannr saved run orders/lookup --inputs-stdin < local-inputs.json
sannr saved run orders/lookup --inputs-file local-inputs.json
sannr saved rename orders/lookup --folder archived --name lookup
sannr saved delete archived/lookup
sannr saved reopen run-RECORDED_ID --stack orders
sannr saved inspect run-RECORDED_ID --stack orders
```

A run that writes to an operation with saved notes (through `saved run` or the
`api_saved_requests` run action) is held before anything is sent, with
`WRITE_HELD_FOR_NOTES`, the notes in `known` and a `notes_digest`; rerun with
`--notes-digest <digest>` (or `notes_digest` in the MCP call) after reading
them. The Workbench's Request view is not held. See
[API calls during coding](api-call-policy.md#saved-notes-arrive-before-a-write).

The document reader also accepts `--file -`. Runtime input files must be inside
the repository, untracked and ignored by Git; symlinks and hard links are
refused. Stdin and declared environment references are alternatives. Do not put
sensitive values in command arguments or shell commands. The library and paired
workbench can supply invocation-local `inputs` objects; they are never saved in
the request document. Credential values continue to belong in the stack's
existing local environment source, never in ordinary request headers or inputs.

The `api_saved_requests` MCP tool exposes `draft`, `list`, `show`, `create`, `edit`, `run`,
`rename`, `delete`, `reopen` and `inspect` using shared functions. Use `action:"list"` for
discovery and `action:"run",ref:"orders/lookup",inputs:{...}` for execution.
Missing and malformed inputs return a named refusal and the input name to
repair. `stack` or `environment` on an invocation must match the saved document.
The browser cannot request arbitrary local input-file reads.
`inspect` reads a bounded redacted response from an existing private receipt;
it makes no API request and creates no new response-retention store.

`action:"draft",stack:"orders",environment:"local",operation:"POST /orders"`
builds a new value-free recipe from the current bound contract. The environment
may be omitted to use the stack's current environment selection. This shared
headless action also supplies the Workbench form: `fields` names each required
path, query, header or body input and its type; `document` contains bindings,
not input values. Required nested JSON objects are expanded into scalar fields,
and JSON or form encoding is selected from the contract. A field's `enum`
contains bounded scalar choices only when the contract declares them and the
credential scan permits them. String inputs are
sensitive by default. Examples, defaults, descriptions and credential values
are never copied. Credentials remain references to current stack authentication.

Draft creation writes no request file and sends no API request (like any command, it can record a usage count). `ready` describes whether the
recipe has all supported required bindings, not whether local values,
credentials or permission to send are available. Unsupported composed schemas,
arrays, untyped fields, unsupported required parameter locations (such as cookie
or formData), unsafe enum choices and nested form bodies produce a blocking warning and
`ready:false`; review these in the advanced editor before sending. Optional
fields are omitted with a count and can be added in the advanced editor. With
no bound contract, only path placeholders are prepared and a warning names the
missing contract basis. Missing bindings report the required contract field,
including a body field such as `body.session_token`, instead of only a generic
binding failure.

`sannr export postman --saved orders --out orders.postman_collection.json`
writes a stack's saved requests as a Postman Collection v2.1 file, with each
typed input as a collection variable that has no value. It sends nothing and
reads no input value; see [export to Postman](imports.md#saved-requests).

## Requests an import wrote

`sannr import` writes a saved request for each complete request of a Postman
collection that has no test, when the import names an environment; see
[requests without a test](imports.md#requests-without-a-test). They are
ordinary saved requests in this format, under `.sannr/requests/<suite>/`,
with a stable id derived from the stack, the suite and the collection item.

Each has a private values file at
`.sannr/stacks/<stack>/local/requests/<reference>.inputs.json`, ignored by
Git, that holds the literal values the collection gave: the file
`--inputs-file` reads. The import report prints the command for one, and
`sannr import readiness` says which requests have every declared input in
their file. An input the collection gave no value for, or whose name reads
like a credential, is declared with no value; a run names it
(`SAVED_INPUT_MISSING`) and sends nothing until the file has it. The
`api_saved_requests` tool sends one with `action:"run"` and `inputFile`.

A saved request names one environment, so an imported one is bound to the
environment the import chose (`--requests-environment`, or the stack's
default). Edit, rename and delete work as for any saved request, and a later
import leaves a changed or renamed one as it is. Deleting one lets the next
import write it again. The Workbench lists them with their fields empty: it
does not read a values file.

## Format version 1

This is a separate format, not envelope v1. Its fixed
`origin:"saved-request-document"` marker makes older direct and batch readers
refuse with `REQUEST_ROUTING_FIELD_UNSUPPORTED`. This marker is structural
format syntax, never a URL or authority; the saved-request reader consumes it
and never forwards it. Nesting alone would be insufficient because older direct
readers default a missing path to the configured root. The existing explicit
envelope-v1 refusal is unchanged. Older versions do not discover this dedicated
directory. Exact published-reader qualification is recorded with the candidate.

```json
{
  "kind": "saved-request",
  "origin": "saved-request-document",
  "format_version": 1,
  "id": "req-8194b0b4-088f-4b66-93e3-4db1fe279468",
  "folder": "orders",
  "name": "lookup",
  "stack": "orders",
  "environment": "local",
  "request": {
    "method": "GET",
    "path": "/orders/{id}",
    "bindings": {
      "path": { "id": { "$input": "order_id" } },
      "query": { "detail": { "$enum": "compact" } },
      "headers": { "x-note": { "$input": "private_note" } }
    }
  },
  "inputs": {
    "order_id": { "type": "string" },
    "private_note": {
      "type": "string",
      "sensitive": true,
      "source": { "env": "ORDER_NOTE" }
    }
  },
  "credentials": ["bearer:ORDERS_TOKEN"]
}
```

Create may omit `id`, `kind`, `origin`, `format_version`, `folder`, `inputs` and
`credentials`; the engine supplies their documented defaults. Edit preserves
the stable id and location; rename changes the location while retaining the id.
`credentials` must exactly match the current selected stack's authentication
reference (or be empty for an unauthenticated stack).

Every value is an explicit `{"$input":"name"}` binding, or a scalar
`{"$enum":value}` that the current contract actually declares as an enum at
that input position. Object/array structure may be saved; arbitrary scalar
values may not. A JSON body can therefore be
`{"title":{"$input":"title"},"enabled":{"$input":"enabled"}}`.
Types are `string`, `number`, `integer`, `boolean`, `object`, `array` and `null`.
Sensitive inputs are strings; split sensitive structured data into individual
string fields. They are scrubbed from the engine's evidence, responses and
usage output. A typed or drafted value of six characters or more is removed
wherever it appears, including common encoded reflections (JSON-escaped,
URL-encoded and base64). A shorter one is removed only where it stands as a
whole value: a whole JSON string or key, a whole header value, a whole URL
path segment or a whole query value, compared as written, URL-decoded,
JSON-escaped and base64-encoded, never from inside a longer word. The
strings the client builds around the concrete request path are built with
the value already removed: the operation name on a stack with no bound
contract (`GET /bot/7/getMe` reads `GET /bot/[redacted]/getMe` in the usage
log, the result, `receipt` and the `view` page), the suggested `note` command
after a run of failures, the note on a redirect that returns to a visited
path, and the operation a held write names (`WRITE_HELD_FOR_NOTES` and the
other notes-digest refusals, a batch's held steps, and the paths of a
redirect the hold did not follow); the notes digest is still computed over
the concrete path. Each path segment is compared whole with the value, so a value's last
character never matters (`Yd.` gives `GET /bot/[redacted]`).

Text the API returns is also read for a URL or absolute path inside a longer
string, such as `Cannot GET /bot/7/getMe` or a link in a message: a path
segment or query value equal to the value reads `[redacted]`, and the scheme,
host, port and the rest of the string are kept. Such a path starts at the
start of the string or after whitespace, an ASCII quote or an opening bracket,
begins with `http://`, `https://` or a single `/`, and ends at whitespace or
at `"`, `<`, `>` or a backquote. Punctuation after it (`.`, `,`, `;`, `:`, `!`,
`'`, or a closing bracket it does not open) is not part of its last segment
or query value unless the value itself ends with that punctuation: with `Yd`
typed, `GET /bot/Yd.` reads `GET /bot/[redacted].`; with `Yd.` typed, it
reads `GET /bot/[redacted]`. A markup closing tag such as `</p>` is not read
as a path, so a value `p` leaves an HTML page as it was sent; a relative
link such as `</v1/items?page=2>` or `</next>; rel="next"` is. A
one-segment link is told from a closing tag only by what follows it:
followed by `;` and its parameters it is read as a path, so a closing tag
followed by `;` (`<b>Note</b>; see`, with value `b`) is rewritten; with
nothing or a comma after it (`Link: </Yd>`) it reads exactly like a closing
tag, and a value `Yd` in it is kept. Inside a longer string, a path is not
read, and a short value in it is kept, after `=` or `:` with no space
(`url=/bot/7`), after `//` with no scheme (`//host/bot/7`), with an
uppercase scheme (`HTTP://host/bot/7`), inside typographic quotes
(`“/bot/7”`), or when it is relative (`v1/bot/7/getMe`).
So an id such as `1` leaves the host, port and `Date` header of the record
intact,
while a field whose whole value is `1` (a header such as
`x-ratelimit-remaining: 1`, a body field `"page": "1"`) still reads
`[redacted]`. A typed value under six characters that the API returns inside
a longer property name is not removed from that name (unless it fills a whole
segment of a path in the name), and field names are
what the client records in the committed knowledge file: declare a value that
must never be committed with an environment source, or make it six
characters or more. An input whose declaration names an environment source is a
secret by declaration (a short PIN or key), whether its value was read from
the variable or supplied by the caller and whatever its `sensitive` flag
says: it is removed wherever it appears, whatever its length, as a configured
credential is. A PIN of `1` from its variable therefore also rewrites the
host and `Date` header of the record.

No input value ever alters what the client writes about the request itself:
the record's provenance (`origin`: times, versions, build and session
identifiers, digests and scope), `request.method` and `request.authUsed`; and
in the usage log row, `ts`, `project`, `origin` (the fixed word `own`,
`vendor` or `other`), `method`, `stack`, `environment`, `status`, `ok`,
`mode`, `authUsed`, `tokenRefreshed`, `idempotencyKeySent`, `purpose`,
`target_source`, `laneWidth`, `throttled`, `throttleWaitMs`, `ms`, `rawBytes`,
`envelopeBytes`, `tokensSaved`, `contractLoaded`, `pagesFetched`, the `drift`
kinds, `knownNotes`, `knownProviderHash`, `friction`, `known`,
`runId` and `session_id`. The row's `path`, `queryKeys` and `host` come from
the request URL and `rateLimitRemaining` from the API's headers; `knownOp` is
the matched operation, which without a bound contract is the method and the
concrete path. They, and any field not listed here, are scrubbed for inputs,
so a typed value equal to a word of an operation template can alter that
template in the row. A run record's `drift`
entries quote what the API returned and are scrubbed like the response.
Configured credentials are not inputs and keep the full scrub of the whole
record, short values included. An input whose declaration omits `sensitive`
(or sets it to `false`) and has no environment source is sent and recorded as
typed. Input objects cannot carry
body-file directives or prototype keys.
Environment sources accept string inputs and are always treated as private,
even if `sensitive` was omitted. A current authentication variable cannot also
be an ordinary request input. Supply other typed values through JSON stdin,
an ignored local input file or explicit invocation inputs.

`source` optionally contains `run_id` and/or `request_id`. It is attribution,
not authority. Assertions are intentionally absent from this core request
format; use existing suites for executable assertion sets. JSON and form HTTP
bodies are supported; multipart, file directives and protocol editors are
outside this first saved-request format.

When a contract is available, its canonical method/path, required parameters,
body fields, declared types and enum bindings are checked at save and again at
send. Contract changes can therefore make a formerly runnable recipe refuse.
A missing contract permits an all-input-bound author-declared route with
structural path names and explicit placeholders; the readiness view reports
the missing contract, and no literal enum can be promoted. Required fields that
an unavailable contract would declare cannot be inferred. A configured but
unreadable contract or undeclared operation refuses with a named repair action.

## History, clone reuse and discovery costs

Reopen reads a bounded private run and produces a new value-free draft. It uses
the recorded canonical operation and current contract field names, names the
missing inputs, and withholds recorded values and authorization. Unknown
operation attribution or absent private evidence is an honest refusal. Rename
and delete affect only the recipe; private execution receipts and source links
remain. A clone can list/show the shared recipe without having its author's
private evidence or values, then supply its own current bindings to run it.

Operation context advertises at most five saved request references, scoped to
the exact stack, environment and canonical operation. The block contains no
request bodies or input declarations, reports serialized `bytes` and omitted
counts, and is capped at 800 bytes (lower when the request budget is smaller).
The context fit removes this block before code-location hints when necessary.
`API_CONTEXT_OFF=1` disables it. Listing is bounded to 500 files/2,000 directory
entries and reports scan omissions or unreadable files rather than inventing
an exhaustive result.

The `saved_request` result block carries stable request identity, this execution
identity, the underlying run id when available, source attribution and private
receipt-write status. It is additional output beyond the request engine's own
envelope budget; whole-workflow measurements must include it. A missing private
receipt is reported as unavailable, never as recorded. No universal time, token
or cost savings claim follows from this feature.
