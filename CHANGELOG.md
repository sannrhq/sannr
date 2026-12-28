# Changelog

What changed in each published version of `@sannr/sannr`. Newest first. A section
says what shipped and when; it does not claim what the change proves. Versions
are published to npm under their prerelease channel and `latest` by default; an
explicit owner decision may keep a particular release on its channel only. Dates are UTC.

Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) headings,
`## [version] - date`. A version that was prepared but never published says so.

## [Unreleased]

- The optional WebSocket adapter, also used for GraphQL subscriptions, now pins
  `ws` 8.23.4, with the hash catalog regenerated so the adapter still loads.
  8.23.2 and 8.23.4 fix four upstream security advisories rated high; among
  them, a server that sent one frame in very many tiny pieces could stall the
  client's event loop. One behavior changes with the pin: a server that sends
  an informational response (such as `103 Early Hints`) before the WebSocket
  upgrade was accepted, and is now refused `WEBSOCKET_TRANSPORT_ERROR`.

- `audit` and `map` find an outbound call or binding that a formatter wrapped
  onto the next line. A URL that opened its own line (`fetch(` with the URL
  on the line below, or a `const API_BASE =` assignment continued below) was
  judged without the line above it and dropped, so a project whose only API
  calls were wrapped reported `NO_API_FOUND`. The line above is now read with
  the URL's line when it ends in `=`, `??` or `||`, or when the URL opens its
  own line directly after a call's `(` or an endpoint-style key such as
  `baseUrl:`. `start` and `connect` read the same scan, so they now plan a
  first stack for such a project. A URL that is a later argument on its own
  line, or a branch of a wrapped conditional, is still not read;
  [docs/discovery.md](docs/discovery.md) lists what counts and what does not.

- Setup over a large contract spends less time reading note histories. Every
  read of an operation's note history worked out that history's two digests,
  and one `start` reads each operation's history about eleven times; for an
  operation with no notes it is the same empty history each time. The digests
  of the empty history are now worked out once per process. On one development
  machine a `start` over a contract of 70,000 operations used about a third
  less processor time and saved the same knowledge file byte for byte. No
  digest, integrity issue or history state changes for any entry.

## [0.1.0-beta.2] - 2026-12-06

- A collection import saves its test claims in the knowledge file of the stack
  that reads them. In a repository with stacks they went to
  `.sannr/stacks/sannr.json` whatever stack the import named, so the import
  printed `imported test knowledge: recorded` while a request through the stack
  showed no `known.from_tests` and `suite run` left every claim `unverified`.
  They now go to `.sannr/stacks/<stack>/sannr.json`: the stack the import's
  environments go to, else the one `--stack` names (the flag was ignored
  without an environment flag), else the default or only stack. The import's
  line names the file. With several stacks and no default, an import of a
  Postman or Bruno collection that names none is refused `STACK_REQUIRED`
  before anything is written, and `--stack` with a name no stack has is refused
  `STACK_NOT_FOUND`; an import makes a stack only from an environment flag. A
  stack that has no knowledge file gets none: the import says the claims were
  not saved. Importing a collection again takes the claims an earlier import
  left in `.sannr/stacks/sannr.json` and removes that file when nothing else
  is in it, so `migrate` no longer offers to make a stack of it. In a
  repository with no stack, an import that makes none is unchanged, with one
  exception: `--stack` without an environment flag on a Postman or Bruno
  collection, ignored there before, is refused `STACK_NOT_FOUND` there as
  well.

- The optional GraphQL adapter now pins `graphql` 17.1.0, and the optional
  WebSocket adapter, used for GraphQL subscriptions, pins `ws` 8.23.1, with the
  hash catalog regenerated so both adapters still load. `graphql` 17.1.0 parses
  an empty selection set (`{ }`) by default; a document that holds one is still
  refused `GRAPHQL_DOCUMENT_INVALID` before anything is sent, as before.
  Upstream in `ws`: automatic pongs are bounded, malformed window-bits and
  version values are refused, and a frame's first two bytes are read without a
  copy.

- A file is named as where an operation is defined or called only when the
  current source scan found it there. The file setup picks by name for each
  operation (`source_file`) is no longer shown as a code location: `show`,
  `map`, `view`, a request's `known.code`, the survey and the Workbench Map,
  operation view and prompts drop it, and `known.code` no longer has
  `remembered` or `not_found` keys. `show --human` says in one line when the
  scan found no location. `init`, `connect`, `stack add` and `stack import` now
  store that hint only for a stack this repository serves, and prefer the file
  where the scan found the definition; every other stack stores `null`. A
  store written by an earlier build keeps its hints. See
  [docs/discovery.md](docs/discovery.md#where-an-api-lives-in-code).

- The Workbench's Request view lists each stack's own operations. Before, all
  stacks shared one bound of 500 operation rows, taken in stack name order, so
  in a large repository the last stacks listed none and the page said they had
  no operations. Each stack's list is now read when the stack is shown, up to
  500 rows of its own, and the `snapshot` action carries each stack's
  `operations_total` without rows. The page calls a stack empty only when it
  holds no operations. A list that is cut short says how many of how many it
  shows, and that **Another endpoint** opens one that is not shown. While a
  stack's rows are read the list says so, and a failed read says the
  operations could not be read. See `docs/workbench.md`.
- Saved notes are no longer cut or withheld to fit the response budget. Every
  request, refusal and batch refusal delivers each applicable note whole, with
  its review label, at any `API_BUDGET`. The budget now counts the envelope
  without the notes, stack facts, account facts, their receipts, the compact
  review labels and note-history warning, and `known.from` when notes are
  present; the rest of `known` and the response are trimmed as before, and
  `budget_min` uses the same measure. A batch refusal carries every held
  step's `notes_digest` with its notes, so the `notes: { omitted: true }`
  form is gone. Notes are bounded when they are written instead: every note,
  stack fact and account fact longer than 8,192 characters is refused on
  every path, and nothing is saved. Most paths answer `NOTE_TOO_LONG`; a
  retirement or a Workbench supersession answers `NOTE_REVIEW_TEXT_INVALID`,
  and a stack fact saved through `api_context_record` keeps its 1,000-character
  limit. A stored note already over 8,192 characters (edited by hand or saved
  by an older version) stays valid; a request delivers it cut, with a line
  naming the cut (`NOTE_CUT`) and the `show` command that prints all of it, at
  most 8,192 characters in all. An account fact stored over 16,384 characters
  is still withheld whole at reading (`ACCOUNT_NOTE_WITHHELD`). The cut is taken
  after configured credentials are masked and never divides a mask. Notes
  that `learn` writes show the base URL and redirect paths up to 2,000
  characters each, marked as shortened, so they always fit. There is no count
  limit on a request: every applicable stack fact and every account fact for
  the account is delivered on every path (HTTP, protocol, a held write, a held
  batch step, a refusal before anything is sent, the CLI and MCP), and a held
  write shows the same facts its `notes_digest` covers. The receipts keep
  `total`, `shown`, `omitted` and `show_command`; `omitted` is 0 except when a
  stack-fact history needs review. `api_note_context` shows everything the
  `notes_digest` it hands out covers: every saved note for the operation and
  every applicable stack fact, whole. It no longer stops at 5 facts or 100
  notes, and `max_bytes` now bounds only the rest of the answer. A damaged
  observation entry no longer hides the saved notes, and a secret-shaped
  record is shown as the placeholder a request shows. If the answer cannot
  show everything the digest covers, it carries no digest and says so
  (`notes_digest_withheld`, code `NOTES_DIGEST_NOT_SHOWN`). One exception, as
  before: when the stack facts were changed outside the tool, they are
  withheld until reviewed, both here and on a held write, while the digest
  still covers them and a write sent with it goes through. `context query`
  shows every applicable stack fact, within its byte bound. `show --scope
  account` prints every account fact. A cut note never ends on half of a
  surrogate pair. What bounds a note is its length when written: 8,192
  characters.
- A saved note now keeps one name through its corrections. Every note has an
  `identifier`, computed on read from its stack, place and first revision; a
  `--supersedes` correction is the next revision of the same note, and every
  answer that returns a note record gives its `identifier` and `revision`
  (`show`, `context query`, `context search`, `api_note_context`, the full form
  of `known` on a request, note, review and retirement receipts). A compacted
  `known` is as before: note texts, review labels, the imported notes' sources
  and hashes, the retired notes' hashes, texts and reasons, and the account
  facts, which now also carry their identifier. `show --history` shows what
  changed from each revision to the one before, by word, in JSON (`changes`)
  and human form. `sha256:` values still work everywhere and now name one
  revision. An ordinary write stores no identifier: only `stack move` and
  `stack import` write a row (in a new `note_identifiers` list beside
  `note_replacements`) so a moved or imported note keeps its name; such a note
  whose row is lost reads with a different identifier. Nothing existing is
  rewritten and the history check stays clean.
- `--by` and `--actor` are accepted on stack facts and account facts, and every
  new note of the three kinds records a precise `recorded_at` time.
  **Behavior change:** `--by` without `--actor` no longer stores
  `actor: agent`; a note saved without `--actor` stores no author kind.
- A stack created by this version has an `origin`: a random UUID stored once
  in `.sannr/stacks/<name>/origin.json` and shown by `stacks --json`. `stack
  import` carries the source's origin and its notes' identifiers. A stack
  created before this version, or migrated from an older layout, has none and
  keeps none (`null`); no command gives it one. Earlier versions ignore the
  file. An `import` of Postman environments that creates a stack gives it an
  origin and an empty knowledge file, so a note can be saved on it at once,
  and says it wrote both; one that changes a stack that already exists leaves
  its origin as it is and writes no knowledge file. See
  [stacks](docs/stacks.md).
- Three fixes from using the client in a real project. One damaged operation
  history no longer fails reads and captures for the stack's other operations:
  queries leave the entry out and name it, `doctor` and feedback report it,
  and a successful request whose observation could not be saved says so in
  `context_capture` (`state: "failed"`, `persistence: "failed"`) without
  changing `ok`. New `context repair --stack <name>` previews a recovery and
  writes nothing; `--apply --if-digest <digest>` applies it after an exclusive
  private backup of the original file. A history over 20 observations keeps
  its last 20, counting the rest from 0 when the count is missing; any other
  invalid entry is removed from the committed file and kept only in that
  backup. Each action names the entry that failed validation and acts on that
  entry only. Before it removes anything, the repair checks each lesson and
  each saved-note contradiction in what it would remove against what it keeps.
  When something is at risk, the preview lists it and the apply is refused
  with `CONTEXT_REPAIR_CLAIMS_AT_RISK` unless `--accept-claims` is given. A
  refused apply changes no file. Each apply leaves a record in
  `api_context.repairs` (the newest 20), which `doctor` names. The check
  compares only with the entry a request for the same identity would read,
  contract digest included; a lesson is shown as a request shows it, with
  credentials replaced in place; and a name from a damaged entry is shown or
  stored only when it is an operation name in the form the product writes for
  its protocol. A response with a status of 400 or more now
  carries `provider_error`: the provider's `code`, `type` and `message`,
  bounded, read from a JSON body's top level or its `error` object, with
  configured credentials removed before anything is shortened. On such a
  response other saved context is trimmed ahead of the body only when that
  lets the body be returned whole; saved notes and stack facts are never
  trimmed (see the first entry in this list). A passing read of up to 1,024
  response characters compacts `known` when its saved context is larger than
  that, keeping note texts, review labels and note-history warnings, and adds
  `known.show_command`, the command that prints the full form.

- Saved notes now arrive by task instead of in every session. The managed
  block that `connect` writes into `AGENTS.md` and `CLAUDE.md` no longer
  copies any saved note, stack fact or inherited lesson; it lists each stack's
  counts, the operations that have notes (identifier and count, at most 20 per
  stack and 60 in all), how many reference files are registered (never their
  paths or titles), and how to fetch them. A request still returns its
  operation's notes in `known`. New `context search "<text>"` (and
  `api_note_context` with `search` in place of `operation`) looks up every
  kind of saved note and registered reference by topic, across stacks unless
  one is named, and sends no request; when no entry holds every word it falls
  back to entries holding some of them, ranked, and says so. New
  `reference add|list|remove` registers local files the lookup may read
  (`.sannr/references.json`: path, title and stack, never the text; confined to
  the repository, at most 256 KiB, single-link, never under `.git/`, a private
  or product-written `.sannr/` location, a dotenv file or a Git-ignored path,
  refused if it holds a credential); for a reference file the lookup returns
  the path and the numbers of the matching lines, never the file's text. A `CLAUDE.md` with an `@AGENTS.md`
  import line no longer gets a second copy of the block when `AGENTS.md` holds
  it, and a copy an earlier version wrote there is removed on the next
  refresh. Mixed versions: an older client that saves a note re-inlines note
  text into the block until it is upgraded; the next refresh by this version
  removes it.
- **Behavior change for existing users:** a write an agent issues by hand to
  an operation with saved notes is now held until the notes have been read. A
  POST, PUT, PATCH or DELETE through `api_request`, `request`,
  `api_saved_requests` or `saved run`, or a protocol call whose effect is not
  a declared read (JSON-RPC calls included) through `api_request` or
  `protocol`, to an operation with active notes or applicable stack facts
  refuses with `WRITE_HELD_FOR_NOTES` before anything is sent. The refusal
  carries the notes in `known` and a `notes_digest`; the same request with
  `notes_digest` (`--notes-digest` on `request`) is sent. On a stack with no
  contract the refusal names the operation as `known` does, with a saved
  request's short sensitive path value already removed. `api_note_context`
  and `show "<METHOD /path>"` return the same digest, so reading first avoids
  the refusal. A digest is refused again with `NOTES_DIGEST_STALE` after a
  note is added, superseded, retired or given a new review decision, and
  only then: it is the same at every token budget and on every machine. An
  authored lesson (`context capture`, `api_context_record`) holds no write
  and is not part of the digest; it is still delivered in `known.scoped`. In a
  batch, nothing is sent before a hold the client can know before the batch
  runs: every such held step, protocol steps included, is listed once, with
  its digest only where its notes fit in the refusal (a step left out says how
  to read its notes). A step the run would refuse for a reason on a named list
  (its own input, its target, its protocol input, plan, adapter or identity,
  `save_to` outside the project) is refused before anything is sent, with no
  digest for it; any other late refusal fails when the step runs, as on
  earlier versions. A write step whose target depends on a value captured in the batch
  is not predicted: it is refused up front with `NOTES_TARGET_UNRESOLVED` and
  no digest when a stack it could reach has knowledge that could hold it,
  unless it carries the digest of the operation it will reach. A step that
  carried a digest and is still held when it runs is refused with the steps
  already sent named. A `method`, `path`, `stack`, `environment`, `upstream`,
  `protocol` or `notes_digest` that is not a string now refuses the call with
  `REQUEST_FIELD_INVALID` instead of being converted (a `path` of
  `["/orders"]` used to be sent as `/orders`). A `method` of `null` is now
  read as absent, so a `GET` is sent (it used to fail with `TRANSPORT_FAILED`
  and send nothing), and a batch step with no `path` now goes to the stack's
  base URL (it used to go to `/undefined`). A write the server redirects to
  another path on the same host is no longer followed when the destination
  has saved notes or its stack has a stack fact (`NOTES_HOLD_REDIRECT_REFUSED`;
  one request carries one digest, so send the write to the destination
  instead), unless the request's digest is the destination's; the refusal
  carries the destination's notes with its digest, and inside a batch it
  counts that step among the steps sent. A `save_to` outside the project is
  now refused as `SAVE_TO_OUTSIDE_PROJECT` with nothing sent (it was reported
  as `TRANSPORT_FAILED`), and a protocol operation name with U+2028 or U+2029
  is refused as `CONTEXT_INPUT_INVALID`.
  Every existing refusal, the production
  write refusal included, still applies first. Saved suites, `verify`,
  `learn`, `doctor`, map probes and the Workbench Request view are not held.
  To turn the hold off, commit `"holdWritesForNotes": false` in
  `.sannr/defaults.json`, but only once every client that reads the
  repository is this version or later: 0.1.0-beta.1 refuses that key.
- Saving a note that matches an active note no longer does nothing: it records
  a confirmation on the saved note (when, by whom and any `--evidence` run)
  and adds no note. Its receipt still says `unchanged` and adds
  `confirmed: true`. `note "<METHOD /path>" --confirms <note-id>` confirms a
  note whose wording differs. `show` and `api_note_context` give each note the
  date it was written, the date it was last confirmed and how many times. A
  confirmation never changes a note's id, text, evidence, evidence class or
  review label, and leaves the history check clean; 0.1.0-beta.1 reads and
  writes a store that holds confirmations.
- A value the client shortens no longer shows the first characters of a
  configured credential. A text or HTML body over the response budget was
  cut to fit before credentials were removed from it. When the body repeated
  the request's credential (an error page that echoes a bearer token, a Basic
  password or a query key) and the cut fell inside it, the part before the
  cut no longer matched anything the removal looks for and was returned in
  `data`: 8 to 37 characters of a 38-character token in our check, at 40 of
  76 budgets from 150 to 900, 23 characters at the default budget. Three
  other values were shortened in the same order: a response header over 200
  characters, a failed check's `actual` value over 200 characters, and a
  page that is not JSON reached while following pagination, whose first 2000
  characters are kept as that page's evidence. The whole credential was never
  returned or written. A shortened body, header or HTTP check value was
  returned only, and no file held any part of the credential. A failed check
  on a protocol request (seen with JSON-RPC) was returned and also written,
  with those first characters, to the run's private evidence file; a non-JSON
  page was written there and not returned. Credentials are now removed before
  any of these values is shortened, and a cut never falls inside a
  `[redacted]` or `[withheld: …]` marker. A non-JSON page is read for
  returned secrets as a whole before its first 2000 characters are kept.
  A failed check's `actual` value could also show part of a secret the API
  itself returned, which `data` withheld. The scan for returned secrets ran
  after the 200-character cut, so it did not recognise a secret the cut
  divided (15 characters of a 31-character value after `Bearer ` in our
  check) or one longer than the cut in a field named like a credential (its
  first 200 characters). Either was returned in `assertions` and, for a
  protocol request, also written to the run's private evidence file. The
  value is now scanned whole, as `data` is, before it is shortened.
  Present in 0.1.0-beta.1.
- A sensitive saved-request input no longer corrupts the stored record. A
  value shorter than six characters (an order id `1` typed in the Workbench's
  Request view, or passed to `saved run` or `api_saved_requests`) was removed
  wherever its characters appeared, which rewrote the host, port, `Date`
  header and the record's own timestamp, version and identifiers. It is now
  removed only where it stands as a whole value: a JSON string or key, a
  header value, or a URL path segment or query value. The operation name on
  a stack with no contract, the suggested `note` command and the
  redirect-loop note are built with the value already removed, whatever its
  last character. Text the API returns is also read for a URL or path inside
  a longer string, counting a value's own trailing punctuation and leaving
  markup closing tags such as `</p>` as sent. Longer inputs, inputs
  declared with an environment source (however their value is supplied, and
  whether or not they are marked sensitive) and configured credentials are
  removed wherever they appear. No input value alters what the client writes
  about the request itself: a run record's provenance, method and credential
  reference, or the usage log row's own fields. The Request view says what
  masking removes.
- `api_request` refuses an `expect` that is not an array before sending
  anything; it used to send the request and report `ok: true` with no
  assertions. A single HTTP request refuses with `EXPECT_NOT_ARRAY`, a single
  protocol request with `PROTOCOL_INPUT_INVALID`. A batch is checked whole
  before its first step, protocol steps included, and refuses with
  `EXPECT_NOT_ARRAY` and `attempted: 0`. A missing `expect`, `null` and `[]`
  still mean no assertions.
- A request made while its configured credential variable is unset says so.
  The envelope carries `auth_missing` (`AUTH_ENV_MISSING`, the variable names
  and where the reference was configured): `sent_without_credentials: true`
  when a response came back, `attempted_without_credentials: true` when the
  network attempt got none. A request the client rejects before any network
  attempt carries no notice. It also appears on batch step results, on
  `suite run --json` and `verify --json` steps and in `learn`'s report, and
  the CLI prints one warning line per variable per command on standard error.
  What is sent, `ok` and exit codes are unchanged.
- `rate_limit` no longer includes `concurrency`. That was the client's own
  lane width, not something the server said.
- With `fields` and a passing `expect`, `data` is what the call returns
  without `expect`, for every kind of response; it used to be `null`.
- `show --human` prints each note's evidence under that note, and each stack
  fact's review line and evidence under that fact. JSON output is unchanged.
- `stack add`, `stack import`, `stack move` and `init` refresh the instruction
  blocks `connect` already wrote in `AGENTS.md` and `CLAUDE.md` to what
  `connect` would write, so an agent's instructions list the stacks that
  exist. Text outside the block is untouched, and a repository that never ran
  `connect` gets no agent file. If the refresh fails, the stack change is kept
  and the command exits 1, naming each file refreshed, the file that failed
  with its reason and each file not attempted; the advice is to fix the named
  file, or repair a malformed block's markers, then run `connect`.
- With more than one stack, `connect`'s closing lines list every stack and
  mark the default, instead of reporting a missing legacy file and "notes are
  not ready". `connect --json` adds `stacks` and `setup.context.stacks` and
  keeps every existing field.
- `telemetry on` no longer records the usage notice when its output cannot be
  read (the null device, or a failed write). The setting still turns on;
  nothing is counted until the next command that can show the notice prints
  it, and the 24 hours start then. The MCP server no longer records the
  notice when its standard output is the null device, and the notice on
  standard error is recorded only once all of it was written. A home turned
  off before it was ever shown the notice, then turned on from another state
  directory, is shown the notice by its next command.
- The install prompt lists everything the usage notice lists: it now names
  the processor type, the Node.js major version and MCP tool counts.
- Usage counts. Unless turned off, Sannr sends one document a day to
  `https://sannr.dev/api/v1/usage`: a random install identifier that links one
  day's document to the next, the version, operating system and processor
  family, Node major version, the previous send date, how many times each
  command and MCP tool ran under the fixed names in `lib/usage-features.json`,
  and how many API requests it executed; nothing about repositories, APIs or
  requests. The contract ships as `lib/usage.schema.json`. Nothing is counted
  or sent until a one-time notice has been printed (in `connect` output, once
  on standard error, or as an extra text block in the MCP server's first tool
  result), and the first document waits 24 hours after it. On macOS and
  Linux no notice is recorded when the stream it would be written to is the
  null device (standard error, or standard output for `connect`); on Windows
  a stream sent to `NUL` is not detected and the notice is recorded as
  before. A notice whose write to standard error fails is not recorded.
  Nothing is counted, sent or shown in a process started with
  `API_CONTEXT_PRODUCT_NAME` set (a test seam), and the sender's user agent
  is a fixed name, not one read from the environment. The MCP server attaches
  none to a tool call made by `mcp inspect`, and records none; one that
  reaches `mcp inspect` anyway (through a proxy that renamed it, or in the
  output of a Sannr command given as its target) is printed on its standard
  error. `sannr telemetry off` (or telling the agent "opt out") writes an off
  marker that holds for every Sannr process run with the same home directory
  until `telemetry on`, marks at once every other state directory on that
  home's list (the CLI and
  the MCP server record the directory they use; at most 256, only directories
  that exist), never waits
  for a send in progress, and sends nothing (a document being prepared or on
  its way may still go out within a few seconds); `SANNR_TELEMETRY=0`,
  `DO_NOT_TRACK=1`, CI environments, processes a test runner marks
  (`NODE_TEST_CONTEXT`, `VITEST`, `JEST_WORKER_ID`), a source tree of Sannr
  (with or without `.git`), a process whose environment names no home
  directory (`HOME`, or `USERPROFILE` on Windows, missing or empty) and any
  `--dry-run` turn it off per process, and a command run with `--offline` starts no send. When off
  cannot be recorded for the home directory, `telemetry off` says where it did
  hold and exits 1. New `sannr telemetry` command:
  `status`, `show` (the exact next document), `off`, `on`, `reset`. A detached
  process sends it, so no command waits for it or changes its output or exit
  code. The install prompt, README, privacy, network behavior, feedback and
  security pages say so; see `docs/telemetry.md`. `capabilities` lists the new
  destination and state files, and the pointer block `connect` writes gains
  one line saying what "opt out" means.
- Usage counts and the Workbench launch: `workbench` counts one per launch
  (`sannr workbench` or `workbench open`); `workbench status` and `workbench
  stop` are not counted. The background Workbench process that an open starts
  is never counted and never shows or records the one-time notice, so on a
  machine not yet told the notice reaches the `workbench open` command's
  standard error or the MCP server's tool result.
- The generated `.sannr/README.md` guide now reads "There's no account, and
  this knowledge is never sent to Sannr" instead of "There's no account and no
  Sannr server", so connected repositories see a one-line change in that
  committed file the next time `connect` or `migrate` refreshes it.
- `connect`'s closing line now reads "I live in your repo, and what I learn
  about your APIs stays here; on my own I send only a daily usage count (see
  telemetry)" instead of "there's no server on my end, and I haven't phoned
  anyone yet".
- No released version wrote `telemetry.json` or `telemetry.off`; every record
  format before this release was a development build, so none is migrated.
- `workbench open` opens a repository's Workbench in one step, with no
  interactive terminal and no pairing code, so a coding agent can do it when
  asked to "open the workbench". It starts a background Workbench for the
  checkout, or reuses the one already running, and opens a connected page in
  the default browser. Each checkout has its own, several can run at once, and
  `--project <path>` names another local checkout. `workbench status` and
  `workbench stop` report on and close one checkout's Workbench; it also stops
  30 minutes after its last page request and after eight hours. The
  `api_workbench` MCP tool gains `open` and `stop` for the repository its
  server is bound to, and refuses another checkout by name
  (`WORKBENCH_REPOSITORY_MISMATCH`) instead of opening it. Results name the
  repository, whether the instance was created or reused, the plain local URL,
  and the browser outcome, with an accepted opener request kept apart from a
  page that actually connected. The installed skill now tells an agent how to
  choose the repository from the conversation and to open it itself.
- Security model of that path, which differs from the terminal launch: the
  page connects with a one-use, two-minute launch grant passed in the URL
  fragment and removed from the address bar at once; the tab keeps its session
  token in `sessionStorage`, so a reload stays connected; several tabs can be
  connected together; and any process running as you in the checkout can ask
  for a launch, where the terminal launch needs a code typed by a person. The
  plain URL still grants nothing. The control endpoint of a running Workbench
  now sits in a directory only its owner can enter. `sannr workbench` with no
  subcommand keeps its typed pairing code and is unchanged, except that its
  refusal without a terminal now names `workbench open`. See
  `docs/workbench-security.md`.
- A session summary's `open` line now names `workbench open`, which needs no
  pairing code, in place of the terminal launch.
- The Workbench page gains two views beside Workbench and Map. **Activity**
  lists the requests this machine's ledger retains, newest first, with the
  caller, status and checks, a Failed filter, and the recorded response read
  only on **Show response**. **Request** sends a request by hand: fields built
  from the current contract, one explicit send through the same client and
  policy as the CLI and the MCP tool, the masked response beside it, an
  advanced structure editor, and save, rename and delete for saved requests.
  Entered values stay in the tab and are never saved. The page still opens on
  the Workbench view, and opening a view sends no request. See
  `docs/workbench.md` and `docs/workbench-security.md`.
- On the Workbench view, **Review decision** under a note records trust, a
  dispute, a request for a run or a retirement to the ledger, as `review` does
  headlessly: attributed to the author marker as a person, with a second
  confirmation before a retirement, and no API request. A refusal writes
  nothing and is shown with its code. Batches and supersession stay headless.
- `stack import <source>` installs one or more stacks from another repository:
  a local path (a repository, its stacks directory or one stack folder) or a
  Git URL fetched with your own `git`, named on stderr before it runs.
  `--stack` (repeatable) or `--all` chooses among several, `--as` renames one,
  `--ref` picks a Git ref, `--dry-run` writes nothing and `--json` prints the
  receipt. The source is validated as untrusted data; its contract, active
  authored notes and stack facts arrive, and `envFile` paths, account facts,
  evidence files and references (only their count), learned shapes and review
  decisions do not. Imported notes
  keep the author's basis, date and source and carry an additive `imported`
  provenance record (source, commit, import date) that `show`,
  `context query`, request `known` blocks, managed instructions and `stacks`
  print. Importing again from the same source is an update that adds, replaces
  and retires upstream notes without touching local ones; an existing name
  from elsewhere refuses and names `--as`. No API request is sent. Older
  clients read an imported stack without the mark. A Git source is fetched
  into a bare temporary repository and never checked out, with `GIT_DIR` and
  the other redirecting `GIT_*` variables removed from git's environment; the
  receipt lists each environment's hosts, credential variable names and
  production flag; every named contract must be one `stack add --contract`
  accepts, with an allowed file name. See `docs/stacks.md`.
- An imported request whose raw body is empty is a request with no body.
  Postman writes `"body": {"mode": "raw", "raw": ""}` for a request that
  sends none, and the importer refused it as an unsupported body
  (`IMPORT_REQUEST_BODY_UNSUPPORTED`), so it was neither a suite step nor a
  saved request. It is now what the same request without the field is, and
  is sent with no body. A raw body of white space or of text that is not
  JSON is still left for a person. The same holds for an empty body block in
  a Bruno source.
- `export postman --suite` gives back the host a collection itself held. A
  collection that spells out one host, in its request URLs or in a collection
  variable, and is imported with `--environment-name` or `--environment-file`
  was exported with its requests under `{{baseUrl}}` and no value, so the
  same file imported into a fresh project found no host. The base URL
  variable now has that host as its value when the import recorded that the
  environment's base URL came from the collection and the environment in
  `stack.json` still holds it. Requests stay `{{baseUrl}}<path>`. A host that
  came from an environment file or a globals file is never written, and
  neither is one the stack was pointed at by hand; in every such case the
  file is what it was before and `report.base_url_variable.value` gives the
  reason. A request the collection gave no host is never written under a
  variable that carries one: it is left out and named. `export postman
  --saved` is unchanged.
- An import with environments (`--environment-file` or `--environment-name`)
  attaches a request to an environment's base URL only where the collection
  ties it there: its URL names the host that became the base URL, or opens
  with the base URL variable. A request with no host of its own (a path
  only, a bare word, an empty URL, or, beside a spelled-out host, a variable
  nothing gives a value) stays in the todo file with
  `IMPORT_REQUEST_HOST_UNKNOWN`, with a test or without, and is neither a
  suite step nor a saved request. Before, such a request with a test became
  a step, and `suite run` sent it to the environment's base URL with the
  environment's credential. Give its URL a host, or open it with a variable
  an environment file defines, to make it runnable. The import report no
  longer tells a person to add a check to such an entry. An import with no
  environment, a request that names another host and one that opens with
  another variable are unchanged.
- The same rule where an import with environments takes no base URL (no URL
  names a host, and no supplied file defines a variable the URLs open with):
  a request is tied to the stack's base URL only when its URL opens with the
  one variable the collection's URLs open with (`{{baseUrl}}`, or a name the
  collection or a supplied file declares). A path only, a bare word and
  a request with no URL stay in the todo file with
  `IMPORT_REQUEST_HOST_UNKNOWN`; where the URLs open with no variable, or
  with more than one, no request is tied and an import with nothing runnable
  is refused with `SUITE_EMPTY`. Before, each such request with a test
  became a step, and in a project whose stack already had an environment
  `suite run` sent it to that base URL with the environment's credential.
  The rule reads the collection and the flags, so the import gives the same
  steps whatever stack the project has. `host_unknown` in the record lists
  the requests given the code, and no longer the tied ones.
- An import with environments records, for each environment, where its base
  URL came from (`collection`, `environment` or `globals`) and a SHA-256 of
  it, as `base_url` in `<suite>.environment-facts.json`, and under
  `host_unknown` the ids of the requests that have no host from it. The URL
  is not added to the record. A record from an earlier version has neither;
  import the collection again to get the host back on export.
- `import capture --suite <name>` turns an imported request that has no test
  into a checked suite step, on the operator's word, in two steps. Observing
  sends one named request once (or every read with `--reads`; a write only by
  its id and alone) and proposes a check from the shape of the response: the
  status, and for a JSON object which fields were present and of what type,
  to three levels and 25 clauses, with no value of the response. Only private
  files are written. `--accept <observation>` sends nothing and writes the
  step with its check labelled `observed`; `--discard` drops the proposal.
  Only a request the import saved, whose todo entry is unchanged and that
  holds no undefined variable, is ever sent. A default environment marked
  production is used only when `--env` names it.
- `observed` is a third value of `assertion_provenance`, beside `translated`
  and `inferred`. An observed check never becomes an imported test claim. It
  survives a new import while the source request is unchanged, is exported
  as a test whose name begins `Observed by Sannr: `, and is read back as
  observed. The import report and `import readiness` count observed checks
  apart, and say how many requests can be captured.
- An import that ends with no checked request removes a suite file of its
  name only when an import or an accepted capture wrote exactly that file,
  by the digest each now records in the manifest (`suite_sha256`), and says
  so. A suite file a person saved or changed is left byte for byte, and the
  report says it is there and which requests back in the todo file are
  still steps in it.
- The import report names each request that the collection gives no
  credential at all and that will be sent with the environment's credential,
  as a saved request or as a suite step, where Postman sends it with none
  (`credential_not_in_collection`). What is sent is unchanged.
- A Postman path variable (`/orders/:orderId` with a value under the URL's
  `variable` list) is now imported as Postman sends it. Before, the importer
  did not read it: a step kept `:orderId` in its path, a run sent that text,
  and the step passed when the server answered 200. Now the value takes the
  segment's place; a value that is one `{{variable}}` makes the segment that
  variable; with no value the request is not a step and waits for a value. A
  value that would have to be encoded is not guessed at, and the request
  stays in the todo file. A collection with no such segment imports to the
  same bytes as before.
- A Postman request with no test can now be sent after an import. When the
  import names an environment, each complete request of the todo file (one
  that lacks only a check, or the value of a variable) is also written as a
  saved request under `.sannr/requests/<suite>/`, with the values the
  collection gave it in a private file,
  `.sannr/stacks/<stack>/local/requests/<reference>.inputs.json`, which Git
  ignores. The report prints one command that sends one
  (`saved run <reference> --inputs-file <file>`); sending is an observation
  and runs no assertion. The document holds no value, and no variable value
  or secret-shaped value is written to a committed file. A request that
  cannot be written stays in the todo file with a code (another host, another
  credential, an unsupported body, a refused header, a limit of the
  saved-request format). The todo file itself is unchanged.
- `import --environment-name <name>` names an environment when there is no
  Postman environment export to pass, for a collection that spells out its
  host: the host most requests name becomes the base URL, under the same
  production rule as `--environment-file`. `--requests-environment <name>`
  chooses the environment the saved requests are bound to.
- A Postman collection with no test at all now imports, with exit 0, when an
  environment is named and at least one request can be saved: it leaves the
  stack, the todo file, the saved requests and no suite file. Without an
  environment it is `SUITE_EMPTY` as before, and its report now says how many
  requests could be saved and with which flags.
- Importing again leaves a saved request a person changed or renamed as it
  is, never rewrites a value in a values file, and deletes nothing; a saved
  request whose source is gone or has become a step is named with the command
  that removes it.
- `import readiness` also reports the saved requests an import wrote: how
  many are ready and, for the others, the names of the missing inputs. It no
  longer counts a step marked as sending no credential as ready on an
  environment that holds a reference; the run refuses such a step.
- `export postman --suite` also writes the complete requests an import left
  in its todo file, with no test, in the collection's original order, and
  names the ones it does not write. It works for an import that left no suite
  file. The provenance manifest of a Postman import records the order of the
  requests and which are complete.
- `export postman` writes a Postman Collection v2.1 file from a saved suite
  (`--suite <name>`) or from one stack's saved requests (`--saved <stack>`),
  to `--out <file>`. Requests sit on a base URL variable: `{{baseUrl}}`, or for
  a suite the name an import with environment files recorded, so a team whose
  Postman environments define `apiRoot` gets `{{apiRoot}}`; a recorded name
  that is refused falls back to `{{baseUrl}}` and the report says why.
  Placeholders and typed inputs become collection variables with no value; a
  credential reference (a step's own, else its stack environment's from
  committed `stack.json`) becomes a variable name inside an auth block. The
  stack environment's reference is the collection's block and a request
  carries a block only where it differs, so importing the exported file with
  the same environment files leaves the stack's environments as they were,
  with one credential or several. Assertions become `pm.test` scripts in the
  forms the importer reads back. The report names every item left out or
  written with a loss, with the reason. The command sends nothing, reads no
  evidence or environment value, refuses to replace a file without
  `--overwrite`, and refuses destinations through a link, outside the project
  or inside `.sannr/`.
- `import --environment-file` now says in words when it would remove or
  replace the credential reference an environment already holds: the
  reference that goes, the one that comes, and how many of the suite's steps
  would then name a reference the environment does not hold. The dry run and
  the real import print it before anything is written, and the report carries
  it as `credential_reference` on the environment's entry. What an import
  writes is unchanged.
- `import --environment-file <postman-environment.json>` (repeatable) turns a
  team's Postman environment exports into the stack's environments. The base
  URL and the credential reference go to `stack.json`. A variable Postman
  types `default` goes by name onto the environment's `localVariables` and
  into a private file, `.sannr/stacks/<stack>/local/<environment>.env`,
  which the environment's `envFile` points at and Git ignores; a variable
  typed secret, untyped or disabled is named in a comment there and is not
  listed. The plan is printed before anything is written. An environment
  with no non-production sign in its host is written as production and
  reported for confirmation (`--production`, `--not-production`); an
  environment changed by hand is left alone unless `--replace-edited` names
  it; a filled-in line of the private file is never rewritten. A later import
  manages `localVariables` name by name: it keeps a name added by hand,
  leaves one taken off by hand off, and takes a name the export types secret
  off the list. `--copy-plain-values` copies values Postman types `default`,
  that neither read nor look like a credential, into the private file only.
  New read command `import readiness [--suite <name>] [--json]` says per
  environment which names are set, missing or withheld and which requests
  that blocks, without the source files. The report gains `environments` and
  `environment.base_url_variable`. See "Postman environments" in
  `docs/imports.md`.
- New per-environment key `localVariables` in `stack.json`: a list of names.
  A `{name}` placeholder in a stack request may take its value from a line
  of the environment's local `envFile` only when that list names it, after
  captures and the committed `variables`. Without the key, with an empty
  list or for an unlisted name, no line is offered, for any `envFile`. A
  listed line is still not offered when a credential reference uses its
  name, when the name reads like a credential or when the value has a
  credential's shape. A step that was refused only because no value was
  known now runs when a listed line supplies one; a step whose placeholder
  nothing defines is refused with `UNRESOLVED_PLACEHOLDER` as before. A
  release that does not know the key refuses a stack that uses it with
  `STACK_KEY_UNKNOWN`. See "The local file" in `docs/stacks.md`.
- `import` names a credential reference after the variable a Postman auth
  block holds: `{{ORDERS_TOKEN}}` imports as `bearer:ORDERS_TOKEN` instead of
  `bearer:POSTMAN_BEARER_TOKEN`, and an API key value the same way. Other
  spellings are rewritten to an upper-case environment-variable name
  (`{{accessToken}}` becomes `ACCESS_TOKEN`) and reported under
  `credential_references`. A literal credential is still omitted and keeps the
  generic reference. An import of a collection whose auth block names a
  variable therefore writes a different reference than before; set that
  variable instead of the generic one. See "Credential reference names" in
  `docs/imports.md`.
- New read command `import conversions <collection> [--suite <name>] [--json]`
  lists every script an import quarantined: the request, the event, the
  reason, a kind, and a JSON Pointer with a line range into the source file,
  plus the constructs a suite has and what no suite step can say. It writes
  nothing, runs no script and never prints script text. Postman v2.1 and v3
  only. The installed request skill tells a coding agent how to work through
  the list. See "Converting what an import left" in `docs/imports.md`.
- `import` chains Postman requests where it is exact. A test statement that
  stores one response field in a variable (`pm.collectionVariables.set("id",
  pm.response.json().id)`) becomes `capture` on that step, and later requests
  that use `{{id}}` take `{id}`. It applies only when no other script in the
  collection could change the variable, every storing request is runnable and
  nothing credential-shaped is involved; otherwise both requests import as
  before. The report gains `chains` and `counts.chained_variables` when a
  chain is made, and `translateTests` returns the recognized writes as
  `captures`. See "Chained requests" in `docs/imports.md`.
- `import` translates more of a Postman test script, only where the suite
  clause is exactly the statement: a type followed by `not.empty`,
  `lengthOf.at.least(1)` or `lengthOf(n)` becomes one clause that carries the
  type and the check together (`{"type": "array", "not_equals": []}`), also
  when an earlier statement of the same test asserted the type. Inclusive
  comparisons, emptiness with no known type and response-time checks are now
  quarantined with a reason that names the form, and a refused assertion no
  longer stops the statements after it from translating. See "Postman
  assertion coverage" in `docs/imports.md`.

- Native Windows is supported from this version: Windows paths and `node.exe`
  are used directly for MCP registration, a package-manager MCP launch runs
  npm's JavaScript entry under Node instead of executing `npx.cmd`, packaged
  skill templates render the same from CRLF checkouts, atomic file replacement
  retries Windows sharing violations instead of overwriting in place, and the
  Workbench uses a local named pipe for discovery and control. Windows CI lanes
  run the core safety set and the native CLI, MCP and Workbench scenarios on
  Node 22 and 24; the full product suite on Windows is an opt-in CI dispatch.
  Windows file privacy relies on NTFS ACLs, which Node's POSIX mode bits do not
  describe. Not yet qualified there: `migrate` refuses an existing evidence
  directory, relative paths from source scanning and some `connect` and `map`
  output use backslashes, and a migrated pre-layout registration can write an
  unescaped backslash into JSON. See
  [limitations](docs/limitations.md#platforms-and-hosts).
- `connect --claude-hook` writes the Claude Code hook in exec form on Windows
  (`command` is Node, `args` the generated words) so it runs without a shell;
  the shell-form string PowerShell could not run is rewritten in place. macOS
  and Linux output is unchanged. Recognition, `unwire` and conflict checks
  accept both forms on every platform. The hook still covers only the Bash
  tool, not Claude Code's PowerShell tool.
- `workbench` opens the browser on Windows through PowerShell's `Start-Process`,
  reading the URL from an environment variable; it used to spawn `xdg-open`
  there and only print the fallback message.
- `view --open` on Windows hands the written page to the same opener
  `workbench` now uses (shared in `lib/os-open.mjs`) instead of explorer.exe,
  which exits 1 after a successful open and so made every `--open` report
  `VIEW_OPEN_FAILED` with exit 1 although the page had opened. macOS and
  Linux output is unchanged.
- The committed pointer block names `node ./node_modules/@sannr/sannr/bin/cli.mjs`
  as the PowerShell form of the CLI, and `connect` on Windows prints the same
  hint, because the `.bin` shim's `.ps1` sibling is blocked by the default
  Windows client execution policy. The install, limitations and quickstart
  docs explain the launchers and which host shell each applies to.
- GraphQL and JSON-RPC envelopes show the same bounded header selection as an
  HTTP request instead of every response header, so a large header set no longer
  spends the response budget before the data. `rate_limit`, always `null` on
  these envelopes before, reads `RateLimit-*` or `X-RateLimit-*` headers as
  `{limit, remaining, reset}`, with `throttled_by_server` and `retry_after_ms`
  on a 429. Header assertions still see every header, and the full set stays in
  private evidence.
- A GraphQL or JSON-RPC request refused before dispatch says what was refused:
  `error.message` is the adapter's reason instead of one generic sentence, and
  `GRAPHQL_VALIDATION_FAILED` adds `error.details`, up to five validation
  messages with their document position. A variable problem names the variable
  and its declared type, never the supplied value.
- The Workbench opens a note on a GraphQL operation (`query Name`,
  `mutation Name` or `subscription Name`) with its trace and Verify prompt;
  opening one used to answer `WORKBENCH_NOTE_INVALID`.
- The optional gRPC adapter now pins `@grpc/grpc-js` 1.14.7 (upstream: a retry
  timer is cleared when a call is cancelled, and a write error after an HTTP/2
  reset reports the reset code in its status), with the hash catalog
  regenerated so the adapter still loads.
- The optional WebSocket adapter, used for GraphQL subscriptions, now pins `ws`
  8.22.1 (upstream: IPC URL paths are no longer cut at a colon, frames never
  carry empty chunks, and Node's own masking is used where available), with
  the hash catalog regenerated so the adapter still loads.

## [0.1.0-beta.1] - 2026-11-03

- First public source release at github.com/sannrhq/sannr; earlier entries were
  npm-only.

- Trim what ships beside the code for the beta. `QUICKSTART.md`, `MIGRATION.md`
  and `docs/alpha.md` are no longer in the package: the quickstart is
  `docs/quickstart.md`, and the import format, envelope v2 equality rules and
  `ENVELOPE_VERSION_UNSUPPORTED` recovery are in `docs/imports.md`, which that
  refusal now names. The alpha ZIP installer is not part of beta releases or the
  public source; install from npm. `docs/workbench-security.md` and
  `docs/dependency-graph-design.md` are rewritten as user pages, and the
  release runbook covers the beta channel. The feedback report is headed
  "beta feedback", `graph --help` no longer labels its commands alpha, and
  `SUPPORT.md` describes the beta.

- Print commands that run after a project-local or npx install. `next` lines,
  doctor `fix:` lines, the survey command and the generated `.sannr/README.md`
  name `./node_modules/.bin/sannr` after a local install and
  `npx --yes @sannr/sannr@<version>` after npx, instead of a bare `sannr` that
  is not on PATH; a global install still prints `sannr`.

- `doctor` on a fresh repository points at `stack add` instead of the
  single-store config file. A probe refused with HTTP 429, or with
  `x-ratelimit-remaining: 0`, reads as an exhausted rate limit (WARN, with the
  reset time when the response gives one) instead of PASS.

- Print runnable commands in more refusals and hints. The single-store
  `migrate --dry-run` recovery, the `show --stack` commands for stack and
  account facts, the Kong importer's `init`/`learn` pointer and the map's graph
  entry point now name this install's command, such as
  `./node_modules/.bin/sannr` or `npx --yes @sannr/sannr@<version>`, instead of
  a bare `sannr` that is not on PATH after a local or npx install.

- Write a note by hand on the Workbench: the operation view opens with **Write a
  note**, and a note view has **New note on this operation**. The note goes
  straight to the ledger as a person-authored note, through the same path and
  refusals as `sannr note --actor person`, saved alongside any existing notes.
  The operation view's agent prompt is now headed "Or have your agent write
  one". Wherever a prompt has only one kind, the kind is a label rather than a
  tab. In the single-store layout both note boxes are disabled and name
  `sannr migrate --dry-run`.

- On the Map, every operation opens on the Workbench: one with no notes opens an
  operation view with a first-note prompt and its recorded runs. A solid gray
  square marks an operation requested with no result recorded, apart from the
  outline for never requested. The legend's groups are separated by rules, and
  a **Copy remap prompt** button asks an agent to rebuild the survey and report
  what changed.

- Rebuild the Workbench as two views behind one switch, Workbench and Map, read
  from the repository's `.sannr/` stacks. The Workbench view lists notes by stack
  with filters for evidence in scope, mismatch and no run, by author and by note
  basis; shows one note with its status, other notes on the operation, saved
  responses and a Verify or Re-verify prompt; and traces it from the claim
  through its evidence run, run scope and shared observation to the contract.
  The Map view draws the retained survey: contracts, stacks, operations, notes
  and runs, and the files that define them, with coverage. Responses are saved
  on this machine outside the ledger; a copied prompt asks an agent to write
  them back. Appearance is Light, Dark or System, with bundled Instrument Sans
  and JetBrains Mono. Columns resize and J and K move between notes.

- Remove the Activity, API map, APIs, Request, Agent handoff and Settings
  screens, the Slate, Paper and Ink themes and their Anton and Courier Prime
  fonts. Sessions stay in `sessions`; saved requests and the request runner in
  `saved` and `api_saved_requests`; the inbox and presence in `api_workbench`.

- Add a copy button to the Workbench pairing code. It copies the code with its
  dashes and shows `Copied`. Where the browser denies clipboard access it falls
  back to copying a selection, and if that fails too it says
  `Copy blocked · select the code`.

- Review notes by full identity, one at a time or in an explicit batch, with
  `review "METHOD /path" --note sha256:<digest> --decision <decision>` (`--by`
  and `--actor person|agent` required) or the MCP tool `api_note_review`. The
  decisions are `trusted`, `disputed` and `run-requested`; the latest wins and
  earlier ones stay in history. Retire a note with
  `note "METHOD /path" "<why>" --retires sha256:<digest> --reason <class>` or
  `api_note_retire`; the original text and provenance stay in history. New
  notes accept `--basis` with one of nine kinds and an optional `--source`.
  `show`, context queries, managed pointers and MCP results carry the latest
  review label with active notes, and `api_note_context` reads one
  operation's notes with their labels, basis and source.

- Hand a note's run request to the repository inbox. Recording a `run-requested`
  review from the CLI or MCP writes one handoff with the verify prompt that a
  second agent can find, read and acknowledge with `api_workbench`; retries add
  none and nothing executes. Labels in `show`, context queries and MCP delivery
  add the request's status: open, acknowledged or run attached. A failed inbox
  write keeps the decision.

- Under tight response budgets, omit review labels with an explicit receipt before
  dropping saved notes; preserve contradiction flags and full labels in read tools.

- Preserve alpha.12 note-history compatibility when reviewing or retiring notes,
  protect review and retirement metadata with a separate integrity baseline, and
  label cited runs that are not on the current machine.

- `connect --base-url <url>`, with optional `--stack`, `--auth` and `--env`,
  creates the first stack in a repository that has none and no contract, through
  the same checks as `stack add`. With no flag, connect picks the one public API
  the code calls; several or none create nothing and print `stack add` commands.
  `--base-url` in a repository that already has a stack is refused with
  `STACK_EXISTS`, and `--auth` or `--env` without `--base-url` with
  `STACK_URL_REQUIRED`. Nothing is written when connect refuses.

- `STACKS_MIGRATION_REQUIRED` now names the migrate path: preview with
  `migrate --dry-run`, apply with `migrate`, then retry `stack add`.

- A fresh repository's generated `.sannr/README.md` describes the stacks layout;
  a repository with a single-store installation keeps its single-store guide.

- Clarify where to set the production write override for MCP and CLI runs,
  including restarting the MCP server after changing its launch environment.
- Scope session completeness to its own missing receipts and unassignable call
  files, so inherited evidence gaps do not hide a clone's new calls or notes.
  Unknown failures stay unknown in the pasted headline; private usage retains
  the process ID for attribution after receipt deletion.
- Label note evidence availability in human CLI output as its attachment-time
  state, so copied provenance does not imply a receipt is present locally.
- Include the new Workbench session runtime and tests in the reviewed public
  source inventory so public-tree staging can proceed.
- The local Workbench server's `snapshot` and `agent` actions carry
  `latest_session`: the newest agent session from the ledger with its fixed
  summary line, or null. The page does not display it.
- `workbench` accepts `--show last-session` and `--show <session id>`. The page
  has no session view and opens on the Workbench view; the terminal says the
  session is recorded and to read it with `sannr sessions`, or that no agent
  session is recorded yet. An id that is not in the ledger is refused with
  `WORKBENCH_SESSION_UNKNOWN`, and a malformed one with
  `WORKBENCH_SESSION_ID_INVALID`. A launched Workbench writes a private
  discovery record under `.sannr/evidence/workbench/control/` and listens on a
  Unix socket for the new `api_workbench` action `show`, which queues a ledger
  session for that Workbench (a forged id is refused as
  `WORKBENCH_SESSION_UNKNOWN`); without a running Workbench, `show` returns
  the `workbench --show` command instead of failing. The page does not display
  queued sessions, although `show` reports `shown` and `summary.open` reads
  `Shown in your Workbench tab` once a paired Workbench has accepted one.

## [0.1.0-alpha.12] - 2026-10-25

- Refresh installation and troubleshooting guides, use runnable npx commands,
  and ship privacy, limitations and support documentation.
- Point fresh setup and note recovery to the correct stack, warn when a doctor
  probe receives an unsuccessful HTTP response, and use the installed CLI's
  verified invocation in teammate guidance.
- Refresh exact protocol adapter pins and their integrity catalog; derive the
  publish channel from the prerelease label. Describe receipt token estimates
  as response-envelope comparisons rather than whole-session savings.
- Prepare the public source inventory and community files while keeping private
  planning, research and build receipts outside the staged public tree.
- Name the public source repository, homepage and issue tracker in the package
  metadata (`repository`, `homepage`, `bugs`), so npm links to them and
  provenance can check the publishing repository.
- Add `api_workbench` action `summary`: this MCP server's own session from the
  local ledger (requests, failures merged once per call, unasserted calls,
  notes added and corrected, drift, refusals, leftovers) with a fixed line the
  agent ends its reply with. Counts come from recorded files only; an
  unattributable count reads `not recorded`, never zero. The session ledger
  totals gain `calls_failed`, `calls_unasserted`, `notes_corrected` and
  `leftovers_not_recorded`. The request skill tells the agent to call it once
  at the end of a task.
- Group Workbench Activity by caller and time, show the newest five requests,
  and combine attention items from the same run. Put saved requests and APIs
  with activity first, with resource groups, live search and filters. Keep the
  map focused on relationships and agent presence in the navigation rail.
- After an explicit Workbench Send or Inspect action, show a bounded, redacted
  response preview with selected headers and recorded timing. Keep checks and
  provenance separate; opening an API index never reads response bodies or sends
  a request. Preserve unknown history and name missing or omitted evidence.
- Polish Workbench controls and Activity: consistent dropdown carets, explanatory
  disabled Send styling, clearer spacing, fewer redundant controls, correct
  singular counts, aligned columns and labeled phone rows. Show relative times
  with absolute timestamps on hover; retain the precision of date-only notes.
- Wait for npm tag propagation with five bounded readbacks before reporting
  `NPM_TAG_VERIFICATION_PENDING`; never retry publication to refresh tags.
- Explain that a methodless route in a Workbench operator message needs an HTTP
  method, using the fixed example `GET /orders/{id}` without echoing private text.
- Return a `data_secrets` receipt naming `reveal_secrets` when agent-visible
  response data is masked. Preserve usable presigned upload URLs in agent
  output; private evidence continues masking them, and configured credentials
  remain protected.
- Clarify terminal Workbench launch, accept route mentions in operator messages,
  and offer pairing recovery without replaying a request. Remove the browser's
  unsupported retrieval claim, report task-label updates, and prune expired
  optional presence records on attachment.

## [0.1.0-alpha.11] - 2026-10-22

- Retry a workbench inbox read when a concurrent writer atomically replaces
  its history file. A replaced inode reports a bounded busy state under
  persistent contention; symlinks and multiple hard links remain refused.
- Launch the workbench directly from the terminal with a repository-local
  handoff inbox. Agent attachment is optional host/task/heartbeat presence;
  agent loss never revokes browser actions. Terminal loss still does.
  Add `api_workbench` attachment and a durable private handoff inbox with scoped
  action references, operator follow-up messages, cursor reads and explicit
  receipt acknowledgments. Pending notices arrive on the next tool result;
  local MCP does not automatically wake an idle model.
- Stop repeating the workbench pairing prompt after approval. Ask for a code
  when a browser requests pairing, then report when it connects. Label browser
  pairing explicitly; it does not establish a coding-agent connection.
- Workbench request forms now derive required fields from the current contract,
  explain missing inputs, and keep advanced bindings and save/provenance controls
  in disclosures. Add the read-only shared saved-request `draft` action.
- Add API map navigation with recorded per-stack operation coverage and a
  retained dependency-survey graph. Opening either view sends no API traffic and
  does not generate a survey; freshness, evidence classes and omissions remain
  explicit.

- Open Workbench API links in a visible detail view with a return path to the
  filtered list. Show recorded notes and scoped response history, with local
  response inspection and explicit missing-evidence and omission states.
- Add an explicitly launched local browser workbench with Activity, APIs,
  Request and Settings screens. Terminal pairing gates private reads and
  actions; current engine policy governs every send. Slate, Paper and Ink
  switch locally. Bounded private response inspection reads existing redacted
  evidence without adding response retention. See docs/workbench.md.
- Add portable saved HTTP requests with typed runtime inputs, credential
  references, value-free history reopening and create/list/show/edit/run/rename/
  delete through CLI and MCP. Save/open/list never send; rename/delete retain
  execution history. Assertion-free runs report assertions not run. Saved
  references add bounded, byte-accounted operation context and honor context-off.
  A format guard makes published alpha.10 readers refuse the document safely.
- Link session calls and attention items to stable operation anchors. Keep
  failures, refusals, missing receipts, unknown attribution and leftovers
  visible with their recorded basis and named omissions, including after a
  later successful call. Offline reports remain script-free and independent.
- Withhold signed response URLs in shared response redaction, including common
  encoded query forms, before private workbench inspection.

- Add an explicit portable API survey: `survey generate`, `status`, bounded
  operation `query`, and JSON/DOT/offline HTML `render`. It reuses the current
  code join, keeps defines/calls/supplies provenance separate, reports coverage
  and freshness limits, and preserves unchanged or failed snapshots. `show`
  and `map` read the saved graph; API requests keep the current source/contract join behavior
  without loading or delivering the survey. No requests or application starts
  occur during survey generation. See [the packaged guide](docs/survey.md).

- Show where a stack operation is defined or called in local code. `show`,
  `map --json` and the offline map/view pages retain file and line locations,
  the matched environment and unmatched counts. Locations say “declared by
  code”; they never upgrade request evidence. Missing remembered files and
  withheld paths remain visible without changing saved knowledge.
- Named-stack HTTP requests include up to five operation-specific locations in `known.code`,
  with their byte cost inside the existing envelope estimate. Context-off
  disables them; the response budget may omit them with a count. Each invocation
  shares a bounded local source scan, with no persisted cache or network discovery.
- Bound route discovery to relevant source files and use indexed function-scope
  lookups. Long-lived clients reuse unchanged source discovery in a private
  process cache, checking file identities on each call and refreshing bindings
  and knowledge. Current request locations take precedence over remembered
  attribution in `known.code`; stored history remains intact.

- Make `npm test` and routine PR CI a bounded local safety check. Keep all
  product regressions under `npm run test:full`, required for release checks;
  truth and stress are selected for relevant changes rather than every commit.
  Remove redundant prose/format tests and replace thousands of graph-usage
  deliveries with direct boundary fixtures. Agent instructions now require
  proportional verification, not test-count floors or blanket gate reruns.
- Separate offline research fixtures into `npm run test:research`, outside the
  product and release gates. Consolidate overlapping feature/QA fixtures and
  CLI lifecycles while retaining unique adversarial and core safety cases.
  Avoid an empty-stdin subprocess race in the feedback safety test helper.
- Add `sannr sessions`, the session ledger: per host session (one MCP server
  process or one CLI invocation), every call with its time, stack, operation,
  status, assertions, notes delivered, what it produced (observation, drift
  records, draft notes, notes written, key-source links) and what it left
  (refusal code with `attempted 0`, error code, unresolved placeholder), with
  totals per session and over the listed range. `--json`, `--since`, `--stack`
  and `--out` (an offline HTML page) are available; `view` gains the same
  Sessions section. Built from local files only; no request is made. Envelope
  token figures are labeled as estimates of the client's own envelopes, not
  savings. See docs/sessions.md.
- Run files now carry a random per-process `origin.session_id` so the ledger can
  group calls by host process; `origin.build_id` names the package build that
  every process of an install shares. Older evidence is grouped by build, host
  and local day and says so.
- The client writes a private outcome record (`envelope-<id>.json`) beside its
  run files when a batch finishes or a single call returns without evidence.
  It holds codes, methods, stack names, statuses, counts and run ids only, so
  refusals, batch cleanup steps and leftovers stay visible after the session.
  It is written only into an evidence directory that already exists. The
  agent-facing envelope is unchanged.
- Record account facts with `note --stack <name> --env <name> --scope account`.
  They stay private and local unless `--shared` explicitly saves the fact and
  credential reference in the stack's knowledge. Requests deliver only facts
  for their stack, environment and credential reference, labeled with date,
  evidence and credential state. Locally salted fingerprints detect credential
  changes; repeating an unchanged note explicitly reconfirms it without erasing
  history. Shared facts need local confirmation on another machine. Values and
  fingerprints never enter shared knowledge or generated instruction blocks.

- Report one current evidence class per operation across stacks, managed
  instructions, show, map, view and local feedback: written, observed, asserted
  or verified by learn. Fresh passing assertions become visible without
  rewriting the learning ledger; stale, missing or changed evidence cannot
  borrow an earlier positive result. Saved note delivery ranks its supporting
  evidence and date within stack and operation groups, and flags bounded
  status/error-code contradictions without deleting authored history.
- Resolved HTTP requests can propose local evidence-linked draft notes for
  contract disagreements. Accept one with `note --stack <name> --accept-draft
  <id> ["<edited wording>"]`; normal history, relationship and secret rules still
  apply. Drafts never commit knowledge automatically. Repeated errors on two
  operations in the same client process propose a restricted stack draft, not
  an inferred account-wide rule. Account facts require an explicit authored note.

- Empty map/audit results and missing-contract setup errors explain the searched
  inputs and point to OpenAPI recovery. The discovery guide lists supported
  route styles and the Python forms that are not detected yet.

- Record stack facts with `note --stack <name> --scope stack`, optionally limited
  by `--operations`. They share operation-note history, supersession, evidence
  receipts and secret checks. Requests deliver up to five applicable facts
  before operation notes, with an omission count and `show --stack` recovery.
  Managed instructions and `show` put stack facts first; context queries search
  them. Existing MCP context-record tools accept the stack form. The packaged
  feedback stack shares its common rules at stack scope.
- Stack facts are additive committed knowledge. Alpha.10 reads and preserves
  them during ordinary writes but does not deliver them; upgrade clients to use
  them. No migration is required. Account facts use their own credential scope.
  Reconnect upgrades exact alpha.10 write guidance while preserving team edits.
- Mask detected response secrets in agent `data`, response summaries and failed
  assertion detail by default. `reveal_secrets: true` explicitly reveals returned
  values; evidence and configured credentials remain masked. Concurrent requests
  with different reveal settings remain separate. Saved suites retain the choice.
- The CLI protocol command honors the JSON envelope's stack selection and
  refuses conflicting command-line and JSON selections.
- Explicit content-type headers, including a stack's static content-type header,
  override JSON and form defaults. They change the header, not body encoding;
  a static JSON header therefore overrides a form request's form content type.

- Non-secret note/history policy refusals use exit 3; secret refusals retain exit
  2. `note --json` emits refusal JSON on stdout. Supersession receipts list
  exactly the new record's evidence, including an empty list; retries distinguish
  saved evidence from newly requested references that were not attached.
- Request assertions name safety-refused regexes instead of reporting an
  ordinary mismatch. Double-brace body text stays literal; single-brace captures
  continue to resolve in batches.
- Multipart uploads infer a part content type from its extension and accept
  explicit `path`, `contentType` and `filename` metadata, including directory
  names. JSON body fields can reference a local UTF-8 or base64 file with
  `{$file:{path,encoding,prefix?}}`; expansion is bounded and the 1 MiB input
  envelope limit remains. Captured values cannot select local files.
- Request knowledge receipts name the resolved stack, environment and provider
  without promoting authored notes to verified observations. Finish setup checks
  for a saved onboarding receipt before replaying it; missing receipts never
  trigger another probe.
- `map` and `view` stay offline by default. `--execute` announces a bounded
  plan of declared GET/HEAD requests and uses each stack's own client settings
  and evidence. Redirects, retries, unresolved path parameters and OAuth grants
  are excluded from these visualization probes and named in their reports.
- Batch captures show names and shapes by default, including in CLI results;
  `reveal_captures: true` explicitly returns values. Captures work inside
  assertions. `finally` requests run after failures, with ordinary request
  policy, and `left_behind` names captured creations not removed by successful
  cleanup. Saved suites preserve these fields; read-only execution checks
  cleanup steps too.
- Contract warnings print once per distinct warning in a process. Human CLI
  output-pipe errors no longer abort admitted requests before their evidence is
  saved; closed stdout is reported on stderr and produces a nonzero exit.
- Response evidence masks credential-shaped text and credential fields using
  the note secret scanner. Replacements carry salted hashes and an explicit
  count; assertions still inspect the original response in memory.
- Map and view status labels wrap inside their columns, and legend descriptions
  move below labels when space is limited. Metric cards and scrollable tables
  also adapt to enlarged text, and long repository paths wrap on narrow screens.
- Map and view offer Light, Dark and System theme controls using the website's
  paper, ink and lime colors. Theme selection works offline without scripts;
  it is not saved between pages.
- Feedback counts operations, verification stamps, written notes and verdicts
  across every repository stack. The local report names its source stores;
  anonymized reports replace stack names, and sends include only the totals.
- `feedback --send` prepares an anonymized payload and private receipt before
  sending through the API client. Human confirmation is required by default;
  `feedback.send` and `SANNR_FEEDBACK_SEND` support explicit `allow` and `never`.
  Credential/path scans, a local 30-second cooldown, no redirects or retries,
  and fixed-shape responses bound the send. Collection alone stays local.
- The package includes the read-only `sannr-feedback` stack, its public contract
  and day-one notes. `stacks` lists it and `show --stack sannr-feedback` reads it;
  repository credentials and files cannot replace its configuration or knowledge.

## [0.1.0-alpha.10] - 2026-10-07

Published under the `alpha` dist-tag. `latest` moves only by an explicit owner
decision. This is the re-qualified candidate that keeps legacy machine state
readable in place (R11); the earlier candidate that moved state was not
published.

- New machine usage rows and OAuth grants write to `~/.sannr` (or `SANNR_HOME`).
  Legacy state stays under `~/.agent-api-poc` for older pinned installations:
  tokens are read there as a fallback, reports count both logs, and doctor names
  the sources and old files. No state is moved back or deleted. Linked stores
  are not read; new private directories and files use 0700 and 0600 permissions.

- The full unit gate runs the map render budget in an isolated phase, with a
  three-second CPU ceiling on Node 22 and two seconds on newer Node versions.
  The one-store-read ceiling remains; every other test runs afterward. An
  isolated hosted Node 22 run still measured 2,138 ms, so isolation alone was
  insufficient to make the earlier two-second check reliable.
- Installed skills select context tools only when those tools are actually listed
  in the current session; the scoped CLI remains available before MCP loads.
- Fresh `connect` inventories a discovered contract into a named stack, so the
  first note does not immediately require migration. Setup conflicts still leave
  the repository untouched, and dry-run reports the intended stack files.
- Setup guides and worked examples use the named-stack configuration and scoped
  knowledge paths. Feedback exit-code regression checks cover written reports,
  static findings, JSON, custom paths and output failures; no new runtime fix is
  claimed for the unreproduced post-write exit-code report.

- Every named stack now contributes its own instruction section and map/view
  viewport. Request notes stay with the resolved stack, including mounted API
  paths. Bounded instruction facts name omitted counts and the scoped `show`
  command; `unsorted` names the operations waiting to be filed.
- Generated `.sannr/README.md` content uses markers. Handwritten text and links
  outside them survive setup and knowledge writes. Exact older generated guides
  upgrade automatically; customized unmarked guides stay intact and doctor
  reports them.

- Named API stacks keep configuration, contracts, knowledge and private evidence
  separate. `stack add` and `stacks` create and inspect integrations; fresh
  contract setup creates the first stack. Requests select a stack and one of
  its environments explicitly or through bounded URL/default routing, refusing
  ambiguous targets before traffic. Existing single-store reads remain available.
- Stack routing retains provider-local Basic credential checks and mounted
  contract diagnostics. Credential-matching scope labels and evidence pointers
  are explicitly withheld in returned results, including repeated protocol
  context; saved records keep their actual resolved scope. Request help now
  distinguishes legacy URL overrides from explicit-stack configuration.
- Existing installations can migrate into named API stacks with a dry-run plan,
  explicit environment splits, contract-based operation placement and private
  evidence grouped by target origin. Unassigned knowledge stays in `unsorted`
  until `stack move` files it. Pre-migration requests and reads remain available;
  capture and notes name the required migration instead of updating the old store.
- HTTP Basic authentication accepts `basic:USER_ENV:PASS_ENV`, resolves both
  credentials within the selected provider's environment, and refuses missing
  or invalid pairs before dispatch. Reflected raw and encoded credentials are
  scrubbed from returned results and local evidence. The MCP description no
  longer treats an arbitrary auth setting as proof that authentication works.
- Concurrent usage receipts retain credential redaction while awaiting their
  state write. Short credentials cannot corrupt client-owned
  mount diagnostics or generated capture identities; private mount prefixes
  are explicitly withheld rather than presented as usable paths.
- Feedback reports show local generation time with its zone and retain a full
  UTC timestamp. Static URL-reference hosts are labeled as references, not
  confirmed dependencies, and GET/HEAD execution is not described as inherently
  free or side-effect-free. Missing onboarding observations explicitly leave
  their cause unknown and never imply an authentication check ran.
- Unmatchable OpenAPI path keys, including literal query suffixes, are skipped
  individually instead of disabling the whole HTTP contract. Inventory and the
  client use the same route list; startup and doctor name skipped keys without
  query values. Unresolved capture explains contract rejection, prefix mismatch
  or ambiguity.
- Primary environments honor `contractPathPrefix`, including imported test-claim
  bindings. HTTP capture and doctor identify the explicit prefix or the existing
  base-URL path inference; canonical operation and contract digest remain bound
  in private evidence under mounts such as `/v1`.

- The MCP server is registered as `sannr`; the tool remains `api_request`.
  `connect` replaces recognized older `api-request` registrations and Codex
  markers without creating a second server. Customized registrations and edited
  skills remain named conflicts; unchanged shipped skills migrate.
- The package exposes one command, `sannr`. Use `sannr request` for API calls.
  Doctor reports the actual registered server key and warns about legacy keys
  and command launchers without executing those launchers.

- The request command accepts `--body <json>` or `--body=<json>` for a single
  HTTP request. The existing client still applies authentication, headers,
  assertions, evidence and execution protection; invalid or conflicting body
  options refuse before a request is sent.
- Suite discovery excludes import metadata (`.todo.json`, `.provenance.json`,
  `.environment-facts.json` and `.import-losses.json`). Reserved suite names
  refuse before writing; damaged real suites remain visible failures.
- `show` surfaces successful, current-scope client observations as **observed**,
  with retained response counts, statuses, timestamps and checked evidence.
  Legacy execution verification remains separate; a response does not renew
  `verified_at` or certify an authored explanation.
- Captured HTTP operations record where their path and query keys came from.
  After a 2xx request such as `GET /things/{id}`, the operation's record gains
  `key_sources` naming the earlier response field that supplied the value
  (`data[].id` of `GET /things`), with observed dates, a count of other fields
  that held it and an evidence reference; the value itself is never stored, and
  object keys that carry data are recorded as `{}` (JSON:API member, attribute
  and relationship names stay readable). A response is never the source of a
  value its own request carried; complete calendar dates are not linked by
  shape, and parameters or fields the contract pins (enums, booleans, date
  formats) are never linked.
  `context keys [--dry-run] [--json]` derives the same links from existing local
  evidence without sending requests. `API_CONTEXT_OFF=1` disables both. A
  damaged `key_sources` list, including one that holds a credential reference
  such as `basic:abc` as a name, never withdraws a record's observations: its
  links are treated as absent, `context query` and `show` name the record with
  `KEY_SOURCES_INVALID`, and the next capture or `context keys` replaces it and
  says so. A bounded `context query` or `show` answer never drops a record
  because of its `key_sources`: a record that fits only without its list is
  returned without it and counted in `key_sources_omitted`, and room is
  reserved so the first damaged record is always named.
- Private evidence run files (HTTP requests, followed pages and protocol
  requests) are written to a temporary name and renamed into place, so a
  parallel request never reads one half written.
- `view` opens with an API map drawn from the knowledge store and its contract
  only. Each operation has one standing (observed, observed after a failed
  attempt, latest response, no response recorded, write with no response
  recorded) computed with the same rules as `show`, with the learned grade shown
  beside it; operations are grouped by contract tag, followed by one row per
  path key with its recorded sources (or "not recorded"), authored notes and a
  full operations table whose method and standing filters need no script. It
  replaces the per-operation freshness list in the page header. The map reads
  key sources through the same query as `show` and `context query`, so all three
  keep exactly the same `key_sources` lists. An operation the store cannot hold
  or query, a damaged key-source list, an unreadable contract
  (including YAML that fails to parse) or a vanished granted provider is named
  on the page instead of failing it, and an unbound scope names its reason.
  `view` no longer refuses the page because of content: a value the secret scan
  flags (a credential-, key- or email-shaped environment name, stored operation
  key, contract path, summary, declared enum value or field name, key-source
  name or field, note, verdict line or saved report line) reads "withheld"
  where it would render, and one line counts what was withheld by kind. The
  scan of the rendered page stays as the last guard; a value that reaches it is
  refused as `VIEW_WITHHOLDING_MISSED`,
  naming the section. The page removes every invisible format character except
  the joiners real scripts and emoji need. `map` includes the same section and
  prints its counts when the store has operations, so a repository that only
  consumes an API no longer reports a footprint of zeros; if the section cannot
  be built, `map` still writes the footprint and names the reason. Other
  repositories get the footprint unchanged. HTTP capture, the undeclared-path
  check, `show` and the map bind a contract below the base URL's own path
  (base URL `…/api`, contract path `/v1/items`) unless one of its routes covers
  that path segment by segment, a `{template}` segment matching any one segment
  (`/{tenant}/items` under `…/acme`); they compare contract and request paths
  with each segment percent-decoded, so `/v1/café` binds. The recorded request
  shape lists query parameter names written into the request path with `=`,
  never their values; a query component without `=` is a value and is not
  recorded, and a name the secret or promotion scan refuses is dropped and
  counted, so a capture no longer fails because of a query name. A record whose
  key-source list is beyond the read bound keeps its standing and the map counts
  the list; a record the bound leaves out reads "history beyond the read bound"
  in `show` (state `unavailable`, no longer `none`) and on the map alike. The
  audit's finding for a probe that substitutes a listed id names the collection
  operation and the field the id came from (`for a listed id (GET /hubs →
  data[].id)`) instead of the id, in `audit`, `map`, the step summary and the
  baseline.

### Upgrade notes

- Run `connect` from the intended new version, then reload the coding host.
  An owned `api-request` registration becomes `sannr`; an edited registration,
  including one saved with a different Node path, remains a named conflict for
  review rather than being overwritten.
- A customized unmarked `.sannr/README.md` stays intact and doctor names it.
  Only byte-exact shipped generated guides gain markers automatically.
- A stack without a contract returns notes only for exact or id-shaped paths;
  human-readable template values can miss the saved note.
- Migration can leave an empty `.sannr/config/contracts/` directory. Its presence
  does not change the active stack configuration.
- Machine state is not moved. New usage rows and OAuth grants go to `~/.sannr`;
  an older pinned installation keeps reading `~/.agent-api-poc`, and doctor
  names both locations. Mixed-version machines therefore keep working, with
  usage counted across both logs.


## [0.1.0-alpha.9] - 2026-10-02

Published under the `alpha` dist-tag; promoted to `latest` after verification.
The immutable package records publication as pending at package-build time;
this source entry records the verified publication and later tag promotion.

- Importing is liberal with provenance again. A request from a Bruno or Postman
  collection stays runnable when its own method, URL, body and authentication
  can be expressed and it has a usable assertion; collection-level or folder-level
  setup, inherited authentication and inherited variables are recorded on the
  step as named, unverified prerequisites instead of withholding it; an omitted
  credential header becomes a credential reference the selected host must bind
  and supply before any request is sent; a quarantined script is reported once
  at its owning level. An explicit no-auth request refuses a host that would send
  credentials. The upstream Bruno test collection imports runnable requests again
  where 0.1.0-alpha.8 imported none.
- Correcting saved API guidance keeps its history. `note --supersedes <note id>`
  and `--alongside` record the relationship; the original text and attribution
  stay in the knowledge file; the client, pointer blocks, HTML view, graph
  exports and receipts show the active guidance. `show --history` reads the
  retained claims, `review --accept-notes` acknowledges a changed history by
  digest, and `review --drop` and `prune` refuse operations that carry authored
  history. Credential references such as `bearer:ENV_NAME` may appear in note
  prose while credential values are still refused. `--evidence run-<id>`
  attaches a local request's provenance without its payload. Installed write
  skills gain the no-manual-edit guidance.

## [0.1.0-alpha.8] - 2026-09-29

Published under `alpha`; `latest` stayed at 0.1.0-alpha.7.

- Imported test knowledge is preserved through collection imports, and the
  optional protocol adapters install again on a fresh default install: the
  gRPC integrity refusal caused by a transitive `@types/node` version drift is
  fixed.
- Authenticated `learn` verification works with a live credential, and a
  file-backed token refreshes during the run instead of failing the request.
- OAuth destinations are isolated per provider.
- Import loss artifacts stay behind the credential guard, and JSON string
  bodies whose wire representation would change on import are quarantined
  rather than rewritten.
- Documentation: the install prompt keeps its blockquote formatting, the
  collection import examples are corrected, Insomnia is no longer named in the
  launch claims, and the README installation instructions are revised.
- Known at publication: importing a Bruno collection whose requests inherit
  collection-level or folder-level setup (a pre-request script or inherited
  authentication) yields no runnable requests; each request is withheld as a
  todo entry that names the inherited setup. The upstream Bruno test collection,
  which imported most of its requests in earlier versions, now imports none.
  Under review against the import policy.

## [0.1.0-alpha.7] - 2026-09-28

Published under `alpha`, then promoted to `latest` on 2026-09-29 by owner
decision; the first version installed by `npx @sannr/sannr`.

- Recorded HTTP observations are surfaced beside legacy records and inside
  exact-scope HTTP results, so a later session sees what an earlier one saw.
- Onboarding metadata recorded before a host restart is replayed after the
  host activates, instead of being lost with the process.
- Named OpenAPI generators are excluded from implementation hints.
- The private-evidence documentation says what stays on the machine.
- Known at publication: the optional gRPC adapter's integrity refusal on fresh
  default installs (fixed in 0.1.0-alpha.8).

## [0.1.0-alpha.6] - 2026-09-28

Published under `alpha`. Carries the unpublished 0.1.0-alpha.5 changes.

- `@grpc/grpc-js` 1.14.5 with its runtime integrity pins.
- The full setup binding stays visible when a host caps tool descriptions.
- Found at publication: a fresh default install with optional dependencies
  selects a newer transitive `@types/node` than the pinned inventory expects,
  and the optional gRPC adapter refuses to load. Core commands are unaffected.
  Fixed in 0.1.0-alpha.8.

## [0.1.0-alpha.5] - not published

Prepared 2026-09-23 and withdrawn during a registry read-only hold; its
changes shipped in 0.1.0-alpha.6.

- Onboarding works when the project declares no contract, and the package's
  network behavior is documented.
- The `doctor` fortune line no longer doubles its punctuation.

## [0.1.0-alpha.4] - 2026-09-22

Published under `alpha`.

- Durable agent setup and a copyable install prompt (`docs/install-prompt.md`)
  that a coding agent can be handed directly.
- Documentation regression checks follow the packaged guides, and the README
  had a voice pass.

## [0.1.0-alpha.3] - 2026-09-22

Published under `alpha`.

- Onboarding asserts the status of its first request instead of assuming it,
  and that request is a bounded, configuration-free read of the public GitHub
  Zen endpoint through the API client, announced by `doctor`.
- Agent guidance ships inside the package, and the verification and capture
  descriptions match what the commands do.
- A compact public package: research material and its dependencies are out;
  the portable setup path is removed; the optional Electron shell is retired.

## [0.1.0-alpha.2] - 2026-09-22

The first public publication to npm, under `alpha`, authorized as an npm-only
release while the source repository stays private. Version set on
2026-09-14; published 2026-09-22.

- Zero dependencies on load: the five protocol adapters are opt-in optional
  packages, exact-pinned and hash-verified before use; core commands run
  without them, and a missing adapter is a named refusal with the install
  command.
- One committed `.sannr/` directory holds the knowledge file, configuration,
  suites, baseline and skills; `migrate` moves an earlier root layout into it.
- Records: graph exports and snapshots go through the same destination guard
  as every other write; evidence locators refuse workstation paths; the usage
  log is capped.
- Output boundaries: repository-controlled strings are escaped before they
  reach a terminal or an HTML report; the preview server is opt-in and
  reports its pid; every output path honors the project boundary.
- Protocol clients: route matching is segment-wise with no regular expression
  compiled from contract text; deadlines inherit a clamped default; declared
  read-only streams need no write flag; payload credentials are refused
  before persistence; GraphQL documents are bounded.
- Cross-repository trust: a publisher is named in the consumer's manifest with
  a reviewed fingerprint; unlisted or mismatched publishers deliver as
  external claims below local observations; claims about other repositories'
  nodes are opt-in; a repository's own lessons are local knowledge; authored
  lessons render into the managed block under a labeled, bounded subsection.
- The low-level `api-request` binary answers `--help` and refuses malformed
  arguments before anything reaches the network.
- The client reads the knowledge file and the contract digest fresh on every
  call, so a long-lived MCP process delivers current notes and confidence.
- Multi-operator assertions evaluate every operator and name the first that
  fails; imported Postman and Bruno assertion chains keep their target;
  the map states its probe coverage instead of implying completeness.
- Release: the consumer CI workflow installs from the registry by default;
  the publish workflow gains an explicit `latest` promotion.

## [0.1.0-alpha.1] - 2026-09-12

A private prerelease on the private repository (a GitHub release with the
alpha ZIP and tarball). Not published to npm.
