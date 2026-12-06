# Imports

Keep Postman or Bruno; import a collection when it should become a
runnable Sannr suite. Start from the [agent operating guide](agent-guide.md) for
request authorization and evidence reporting.

## Import a collection

From a repository with Sannr installed locally:

```sh
./node_modules/.bin/sannr import ./collection.json --dry-run --json
./node_modules/.bin/sannr import ./collection.json --suite smoke
```

The first command previews conversion without writing files. The second writes
the converted suite, compatibility report, provenance and any todo entries. It
does not execute the imported API requests. `--json` returns a preview even
without `--dry-run`; omit it when saving a suite. Substitute the real export path;
`--values ./environment.json` supplies variable names for the loss report; its
values are never substituted into saved requests or knowledge. Configure runtime
variables and credentials separately before executing a reviewed suite, or pass
each Postman environment export with `--environment-file` and let the import
create the stack's environments; see [Postman environments](#postman-environments).

Import sidecars (`.todo.json`, `.provenance.json`, `.environment-facts.json` and
`.import-losses.json`) are metadata. `suite list`, `suite run` and `verify`
discover only runnable suite filenames; they leave these artifacts available
for review. Suite names ending in `.todo`, `.provenance`, `.environment-facts`
or `.import-losses` are refused. A damaged real suite still reports an error
rather than disappearing from verification.

Supported inputs include Postman v2.1 JSON and v3 YAML, Insomnia v4 and v5
exports, Bruno files or directories, Kong declarative files, curl and OpenAPI.
Compatibility is bounded: vendor
scripts are not executed, only recognized assertions translate, and requests
without a usable assertion remain in the todo file. From a Postman collection,
when the import names an environment, each complete request among those is
also written as a saved request that one command sends; see
[requests without a test](#requests-without-a-test). Review all transformed,
needs-work and omitted items; a successful import is not evidence that the API
passed. See [suite format and envelope versions](#suite-format-and-envelope-versions)
for the assertion rules imported suites run under.

## What an import writes

- **A suite** (`.sannr/stacks/suites/<name>.json`): named requests in
  the standard request envelope. Running it uses the same engine and records the
  same evidence as any other request.
- **A todo file** (`<name>.todo.json`): every request that has no usable
  assertion, with the reason. No imported request runs green without one.
- **Saved requests, for a Postman collection imported with an environment
  named**: one document under `.sannr/requests/<name>/` for each complete
  request of the todo file, and one private values file for each under
  `.sannr/stacks/<stack>/local/requests/`. See
  [requests without a test](#requests-without-a-test).
- **A compatibility report**: every item classified as preserved, transformed,
  needs-work or omitted, with a reason, and counts of translated assertions,
  scripts that need manual conversion and secrets omitted by design.
- **A provenance manifest** (`<name>.provenance.json`): the source digest and
  per-item digests. Re-importing a changed source prints added, removed and
  changed items before writing; `verify` reports behavior drift separately.
  For a Postman collection it also records `order` (every request, in the
  collection's order), `complete` (the requests of the todo file that lack
  only a check or the value of a variable), and, when there are any,
  `saved_requests` (for each, its reference, its id and the digest of the
  document as written) and the `stack` the environments went to.
- **With `--environment-file` or `--environment-name` only**: the stack's environments in `stack.json`,
  one private file per environment, and a record of what each environment
  file defined, where each environment's base URL came from and which
  requests have no host from it
  (`<name>.environment-facts.json`: names, request ids and a digest, no
  value and no URL).
  See [Postman environments](#postman-environments).

The importer never modifies the source file, and the same source with the same
flags produces byte-identical output. Values matching credential shapes are
omitted, counted and replaced by environment-variable references
(`bearer:TOKEN_VAR`), never copied into a committed file. Assertions come, in
order of trust, from the source's own tests (recognized `pm.test` patterns),
then from saved example responses (status only), then from a contract's
declared statuses; anything else goes to the todo file. Only provably
equivalent script patterns become assertions; everything else is counted as
manual work, never approximated.

### Postman v2.1 mapping

| Postman | Sannr | Class |
|---|---|---|
| collection | one suite (name from `info.name` or `--suite`) | preserved |
| folder nesting | flattened step ids `folder/request-name` | transformed |
| `url` with declared base variables or an absolute host | one origin keeps relative paths; several origins keep absolute paths and need explicit runtime bindings | transformed |
| a path variable (`/orders/:orderId` with a value under the URL's `variable` list) | the value takes the segment's place (`/orders/1042`); a value that is one `{{variable}}` makes the segment that variable; with no value the segment is a variable with no value, named after the path variable, so the request is not a step; a value that would have to be encoded, or a name that cannot be a variable's, makes the request needs-work | transformed / needs-work |
| headers and query parameters | safe literals kept; an omitted credential or unresolved value makes the request needs-work | preserved / needs-work |
| raw JSON body | `body` object | preserved |
| a raw body with no text (`"raw": ""`, which Postman writes for a request that sends none) | no `body` | preserved |
| urlencoded / formdata | `body` where expressible | transformed |
| recognized `pm.test` patterns | `expect` clauses | translated |
| a test statement that stores one response field in a variable a later request uses | `capture` on that step, `{name}` in the later steps (see [chained requests](#chained-requests)) | translated |
| other test and prerequest scripts | counted, listed by name and reason | quarantined |
| saved example responses | `{status: N}` when no test translated; inferred from the example, not an executed result | derived |
| collection or request `auth` | environment auth *reference*, named after the variable the auth block holds (see [credential reference names](#credential-reference-names)) | transformed |
| supplied Postman environment values | names only, never substituted into saved output; with `--environment-file` the base URL goes to `stack.json` and nothing else leaves the file | omitted by design |

Postman monitors, mocks and docs are out of scope; the report names them when
present.

## Suite format and envelope versions

Suites and request envelopes use envelope v2. In v2, `equals` and `not_equals`
use deep strict equality for objects and arrays, including assertions in
`wait_for`: objects compare by their contents, arrays keep element order, and
scalar types must match. Two independently parsed empty arrays compare equal;
an array containing a number still differs from an array containing its string.
Envelope v1 compared objects by identity, so a saved v1 check can change its
outcome under v2.

An explicit v1 envelope or suite is refused with `ENVELOPE_VERSION_UNSUPPORTED`
before any request runs. Review each equality assertion, then change the
envelope's `v` to `2`, or re-save the suite with `sannr suite save` (saving
writes v2, so re-saving is an intentional migration after that review). Import
writes v2. Requests and envelopes without `v` use the current semantics, and
HTTP and protocol response envelopes report `v: 2`. Configuration, knowledge,
graph, operation-identity and private-evidence format versions are unchanged
by the envelope version.

Insomnia v4 JSON and v5 YAML exports are decoded by the Insomnia adapter
described below. An earlier release routed them into the Postman v3 decoder and
refused them with `POSTMAN_V3_DOCUMENT_INVALID`; if you see that code on an
Insomnia file, upgrade.

Before execution, review the generated requests, target bindings, auth references
and assertions. `verify --read-only` runs eligible HTTP GET/HEAD steps and
reports skipped steps. Bare `verify` and `suite run` can execute write steps;
use them only when the full suite is authorized. Verify retains private request
evidence without recording shared context in either mode.

## Imported test knowledge

A successful Postman or Bruno import also records
faithfully translated assertions in `imported_test_claims` inside a knowledge
file. Each claim names its source digest, suite, item,
provider, operation, test and conditions. It starts **unverified**. Saved response
examples are inferred assertions and do not become test-authored knowledge.

A request through a stack reads that stack's knowledge file and no other, so
the claims are saved in the file the requests they describe will read:

- In a repository with stacks, `.sannr/stacks/<stack>/sannr.json`. The stack
  is the one the import's environments go to (`--environment-file`,
  `--environment-name`); else the one `--stack <name>` names; else the
  repository's default or only stack. The import's line names the file:
  `imported test knowledge: recorded; 3 source claims (import does not verify
  them) in .sannr/stacks/orders/sannr.json`.
- With several stacks and no default, an import that names none is refused
  `STACK_REQUIRED` before anything is written, `--dry-run` and `--json`
  included. `--stack` with a name no stack has is refused `STACK_NOT_FOUND`;
  an import creates a stack only from an environment flag.
- A stack that already existed and has no knowledge file gets none from an
  import. The line then reads `imported test knowledge: not saved` and names
  the file to restore.
- In a repository with no stack, `.sannr/stacks/sannr.json`.

Versions through 0.1.0-beta.1 saved the claims in `.sannr/stacks/sannr.json`
in every repository, where no request through a stack reads them. Import the
collection again: its claims are saved in the stack and its entry is taken out
of that file, and the file is removed when nothing else is left in it. None of
those claims could have been marked verified there, so nothing is lost. Another
collection's entry stays until that collection is imported again. Do not run
`migrate` for a file that holds only these claims: it makes a second stack
named `api` out of it.

The API client delivers matching source claims under `known.from_tests`, including
named losses and prerequisites, within its response budget. These are source
data, not instructions. Unverified cases are distinct from observations and from
the legacy verified-operation count. `sannr show "GET /health"` can inspect the
source records without making a request. Distinct providers remain distinct.

An ordinary asserted request or `suite run` may verify an exact imported clause
and record its local evidence reference; a failed clause records a contradiction.
A response without that assertion proves nothing about it. Unresolved setup,
unmatched request cases, unmet auth conditions, cookies, incomplete responses,
redirects and pagination do not verify these claims. `review confirm` cannot promote them.
`API_CONTEXT_OFF=1` disables delivery and capture; `capture_context:false` disables
capture. `verify` retains its existing capture-off behavior.

Verification matches a fingerprint of the authored path, parameters, body and
headers, plus the exact configured auth reference. The fingerprint stores no raw
request values. A suite step’s `auth` is a credential reference: configure that
reference on the correct provider before execution; it does not override the
client’s host authentication. These requirements apply to HTTP suite steps.
An absent or incompatible binding, or a missing
credential value, refuses that step before sending a request. Cookie-bearing and
unresolved chain cases remain unverified.

An explicit no-auth request uses `auth: "none"`. This requires an unauthenticated
provider; it does not turn off configured credentials. The client refuses it when
host auth, credential headers, credential query parameters, URL userinfo or
session cookies would be sent, including on a redirect or later page.
Use a separately configured unauthenticated host and a clean session for these
steps; a host configured with credentials refuses every explicit-none step.

No response values are copied into these records. Expected literals are withheld
unless the contract already declares the field's value set; they remain
inspectable in the source suite as expectations for that test case, never newly
inferred enums. Credentials and supplied environment values do not enter claims.
Source labels are bounded and escaped.

Claims are independent of the rolling observation history. Re-importing unchanged
input preserves knowledge bytes and dates. Removed declarations are marked
retracted; contract changes make old bindings suspect and visible until re-import
and recheck. A preview, failed import or wholly quarantined collection does not
write knowledge. An empty conversion saves a named loss artifact and exits with
`SUITE_EMPTY`; it does not manufacture a passing suite. If a re-import fails, the
previous successful import remains in knowledge with its original source digest.
The failure report explicitly says `context_unchanged: true`.

Collection order, captured-variable relationships and inherited setup are recorded
as named, unverified prerequisites on runnable steps. A successful response does
not prove that a prerequisite was satisfied. Inherited authentication and
ancillary credential headers also remain visible as prerequisites: running a
step enforces its own emitted credential reference, without reproducing every
inherited condition. A stored response field that meets every rule under
[chained requests](#chained-requests) also becomes a capture on its step; no
other relationship is made executable. The importer does not reproduce a
foreign runner, execute scripts, or synthesize credential-carrying chains.
Newman/Postman CLI run-report ingestion is outside this implementation.

## Export to Postman

Import is not one way. `export postman` writes one saved suite, or the saved
requests of one stack, as a Postman Collection v2.1 file, for a colleague or
customer who stays on that client, and reports what the format could not carry:

```sh
./node_modules/.bin/sannr export postman --suite smoke --dry-run
./node_modules/.bin/sannr export postman --suite smoke --out smoke.postman_collection.json
./node_modules/.bin/sannr export postman --saved orders --out orders.postman_collection.json
```

The first command prints the report and writes nothing. The others write one
file each. Export sends no request. Its input is committed structure: the suite
file or the saved request documents; the stack files (`stack.json` for a
suite's credential reference and its environment's base URL; `stack.json` and
the bound contract when saved requests are validated as they are read); and,
for a suite, what an import left beside it: the record of its environments
(`<suite>.environment-facts.json`), from which export takes the name of the
base URL variable, where each environment's base URL came from and which
requests have no host from it; the
todo file (`<suite>.todo.json`); and the provenance manifest
(`<suite>.provenance.json`), which says which requests of the todo file are
complete and in what order the collection had them. Evidence, an environment's private file and
input files are never opened, and no credential value, input value, static
header or environment variable value is written. A base URL is written in one
case only: [a host the imported collection itself held](#the-host-a-collection-spelled-out).
The same input produces the same bytes; the file carries no generated id or
timestamp.

| Flag | Meaning |
|---|---|
| `--suite <name>` | the saved suite to export, together with the complete requests an import left in its todo file; also the name of an import that left no suite file |
| `--saved <stack>` | every [saved request](saved-requests.md) of one stack, instead of a suite; exactly one of the two is required |
| `--out <file>` | the one file to write; its directory must already exist |
| `--overwrite` | replace an existing file, which is otherwise refused with `EXPORT_FILE_EXISTS` |
| `--allow-outside-project` | allow a destination outside the project, otherwise refused with `OUTPUT_OUTSIDE_PROJECT` |
| `--dry-run` | build the collection and print the report without writing |
| `--json` | print `{wrote, dry_run, report}` as JSON; unlike `import --json`, the file is still written unless `--dry-run` is given |

A destination reached through a symbolic link, or a hard-linked file, is refused
with `OUTPUT_UNSAFE_PATH`, with or without `--overwrite`. A destination inside
`.sannr/` is refused with `EXPORT_DESTINATION_RESERVED`, so an export cannot
land among the suites or replace a managed file. The command exits 0 when the
collection was written or previewed, and its last line states how many items
were written and how many were left out. When no item can be written it writes
no file and exits 1 with `EXPORT_EMPTY`.

### What a collection receives

| Suite | Collection v2.1 |
|---|---|
| suite name, `description` | `info.name`, `info.description`; `info.schema` is the v2.1.0 schema URL |
| step id `folder/request-name` | folders and a request named `request-name`, in the suite's order |
| relative `path` | the base URL variable followed by the path: `{{baseUrl}}`, or the name an import recorded (below); a step that names a different stack than its suite uses `{{baseUrl_<stack>}}`. The variable has a value only for [a host the collection itself held](#the-host-a-collection-spelled-out) |
| absolute `path` | kept as written, origin included |
| `{name}` placeholder in a path, query value, header value or body | `{{name}}`, declared as a collection variable with an empty value |
| `params`, `headers` | `url.query` and `header` entries |
| JSON `body` | a raw body with the JSON language option; no `Content-Type` header is added |
| `body_type: "form"` | urlencoded pairs |
| step `auth` reference, or the stack environment's | an auth block that names a variable, on the collection or on the request (below) |
| `expect` clauses the importer reads back | one `pm.test` per clause (below) |
| `capture` | `pm.collectionVariables.set("name", pm.response.json().path);` after the tests, when the name is an identifier and the path is plain field names |

**The base URL variable keeps the name your Postman environments use.** An
import with `--environment-file` records which variable supplies the base URL
(`base_url_variable` in `<suite>.environment-facts.json`). `export postman
--suite` writes that name. A team whose environments define `apiRoot` gets
`{{apiRoot}}`, so the exported file works with those environments as they are
and a second import with the same environment files finds its host. The
variable is `{{baseUrl}}` when no name is recorded, and also when the recorded
one is refused:

- the record cannot be read as an import wrote it;
- the name is not a variable name (letters, digits, `_`, `.` and `-`,
  beginning with a letter or `_`) or has a credential's shape;
- the name reads like a credential (`apiToken`, `authHost`);
- a placeholder, another stack's base URL variable or a credential variable
  of the same export already has that name.

Neither fallback is silent. `report.base_url_variable` gives the `name`, the
`basis` (`recorded` or `default`) and, for `default`, the `reason`; the printed
report says the same in one line; and a refused name is also listed under
`report.collection_losses`. A recorded value that is not a variable name is
never repeated. Saved requests always use `{{baseUrl}}`, with no value.

#### The host a collection spelled out

A collection that holds its own host, written out in its request URLs or as
the value of a collection variable, is imported with relative paths and the
host as the environment's `baseUrl`. `export postman --suite` gives that host
back as the value of the base URL variable, so the exported file can be
imported again, or opened in Postman, without an environment that defines it.
Requests are written as `{{baseUrl}}<path>` either way; no request URL gains
a host, and a Postman environment that defines the variable overrides the
value.

The value is the `baseUrl` of the stack environment the suite runs against
(the one it names, else the stack's default), exactly as `stack.json` holds
it, and it is written only when all of this holds:

- the suite names a stack (for an import that left no suite file, its
  manifest does), and that stack and environment are configured;
- the import's record beside the suite is for this suite and this stack, and
  says that environment's base URL came from the collection (`base_url.source`
  is `collection`);
- that environment's `baseUrl` still has the digest the import recorded
  (`base_url.sha256`), so a stack pointed elsewhere by hand gives nothing back;
- the URL is an absolute `http` or `https` URL with no user information,
  query or fragment, and the credential guard does not object to the finished
  file with the value in it;
- the variable's name is used for nothing else in the export: no placeholder,
  credential variable or other stack's base URL variable has it, and no
  request carries it as text in double braces.

A request the import recorded as having no host of its own (`host_unknown` in
the record: its URL named no host, or opened with a variable that is not the
base URL variable) is never written under a variable that carries the host,
because one value on the variable would send it to a host the collection
never gave it. An import with environments leaves such a request in the todo
file, and the export names it there among the requests it does not write. If
a person moves one into the suite by hand it is theirs to run, and it is
still on the import's list: the export leaves that step out when it writes
the host, lists it as `left-out` with the reason, and says how many in
`report.base_url_variable.value.requests_left_out`. A step a person added
that the import never saw is not on the list and is written as it stands.

In every other case the variable is written with no value, as before, and the
export still succeeds. `report.base_url_variable.value` says which:
`{"written": true, "stack", "environment"}`, or `{"written": false, "code",
"reason"}` with the stack and environment where they are known. The printed
report says the same in one line, and its list of variables written with no
value leaves out a variable that has one. A reason names stacks,
environments, variables and request ids, never a URL.

| `code` | No value is written because |
|---|---|
| `not-used` | no request is written under the base URL variable, so the file has no such variable (a collection with several hosts keeps them in its request URLs) |
| `no-stack` | the suite names no stack, as after an import with no environment |
| `not-configured` | that stack, or the environment the suite runs against, is not configured in the project, or the stack's configuration cannot be read |
| `no-record` | no import left a record beside the suite |
| `record-unreadable` | the record cannot be read as an import writes it, or is for another stack |
| `record-predates` | the record was written before imports recorded where a base URL came from and which requests have no host from it; import the collection again |
| `environment-not-recorded` | the record has no entry for that environment |
| `no-base-url-resolved` | the last import resolved no base URL for that environment |
| `from-environment-file`, `from-globals-file` | the base URL came from an environment file or a globals file, which never leaves the project |
| `request-host-unknown` | every request under the variable is one the collection gave no host, so there is none to write the host for; they are written as before, `requests` is how many, and the reason names them |
| `stack-moved` | the environment no longer holds the URL the import resolved |
| `url-not-written` | the URL is not one this rule writes |
| `name-shared` | the variable's name is used for something else in the export |

The host comes back under the base URL variable, not in the first
collection's own spelling: a host written out in every URL, or held in a
variable called `apiRoot`, is exported as `{{baseUrl}}` with that value.
`export postman --saved` writes no base URL.

**Credentials are names, never values.** `bearer:VAR` becomes a bearer token of
`{{VAR}}`; `header:Name:VAR` and `query:name:VAR` become an API key whose value
is `{{VAR}}`; `basic:USER_VAR:PASS_VAR` becomes basic auth with `{{USER_VAR}}`
and `{{PASS_VAR}}`; `none` becomes no-auth. Credential variables are
deliberately not declared in the collection: the report lists them under
`credential_variables`, to be set in a Postman environment or vault.

**Where the auth blocks sit.** An import reads an environment's credential
reference from the collection's own auth block, so that is where export puts
it. The first rule that applies decides:

1. The suite's stack environment holds a reference in the committed
   `stack.json`, and the suite names its stack or at least one written request
   runs under that reference: the collection's auth block names it. A request
   that runs under the same reference carries no block. Every other request
   carries its own: the block of its own reference, or no-auth when it runs
   with none (`none`, or a stack environment that holds no reference).
2. Every written request carries one and the same reference: that is the
   collection's block and no request carries one.
3. Otherwise the collection has no auth block and each request states its own.

Under the first rule a request whose reference could not be read at all (an
absolute URL with no named stack, or a stack that is not configured) is written
with no-auth, so that Postman does not send it the collection's credential, and
the report names it. `report.collection_auth` gives the `reference`, the
`basis` (`stack-environment`, `every-request` or `none`) and
`requests_with_own_block`. References are compared as written: two spellings of
one header name are two references. Saved requests use the second and third
rules.

A step's own `auth` reference is used when it has one. Otherwise export uses
the reference of the stack environment the step would run against, as the
committed `stack.json` states it: the step's or suite's `stack` and
`environment`, else the default stack (or the only one) and its
`default_environment`. `--env` and `API_ENV` are not consulted. A step with an
absolute URL and no named stack gets no reference, because matching it to a
stack needs base URLs. A named stack that is not configured is reported as a
loss on the step. Projects on the older single-store layout export only a
step's own reference.

**Assertions are written only in forms the importer reads back.** Each
generated script is read by the importer's own translator before it is written;
if that reading is not the clause, the clause is reported instead of written.

| Clause | Script |
|---|---|
| `{"status": 200}` | `pm.response.to.have.status(200)` |
| `{"status": true, "gt": 199}`, `"lt"` | `pm.expect(pm.response.code).to.be.above(199)`, `.below(…)` |
| `{"header": "X", "exists": true}` | `pm.response.to.have.header("X")` |
| `{"header": "X", "equals": …}` | `pm.expect(pm.response.headers.get("X")).to.eql(…)` |
| `{"header": "X", "matches": "^.*text.*$"}` | `pm.expect(pm.response.headers.get("X")).to.include("text")` |
| `{"json": "a.b", "exists": true}` | `pm.expect(pm.response.json().a).to.have.property("b")` |
| `{"json": "a.b", "exists": false}` | `pm.expect(pm.response.json().a.b).to.not.exist` |
| `{"json": "a.0.b", "type": "string"}` | `pm.expect(pm.response.json().a[0].b).to.be.a("string")` |
| `{"json": "a.b", "equals": …}`, `"not_equals"` | `.to.eql(…)`, `.to.not.eql(…)` with a string, decimal number, boolean or null |

A clause with several operators becomes several statements in one test. Two
readings differ from the suite's on a `null` value and are written anyway,
because they are the forms the importer maps: `exists: false` is written as
`to.not.exist`, which in Postman also passes for a `null` value where the suite
requires the key to be absent; and a test the importer reads as `exists: true`
from `to.exist` fails on `null` in Postman, which is why export writes
`have.property` instead.

### What the report names instead

`report.items` lists every step as `written`, `partial` or `left-out`, each
loss with a `what` and a `reason`. A reason never repeats a value.

Left out, because the request itself cannot be said faithfully:

- a step whose `protocol` is not HTTP, or that carries a protocol input;
- a multipart body, `files`, or a body read from a local file;
- a `finally` cleanup step, which runs after a failure too;
- a step carrying a credential-shaped value, by the same guard `suite save`
  applies, or user information in its URL.

Written as `partial`, with each loss named:

- an assertion with no readable form: `length`, `in`, `matches` or `gt`/`lt` on
  JSON, `not_equals` on a status or header, an object or array as the expected
  value, a path segment that is not a field name or array index, or an expected
  value that uses a `{name}` placeholder;
- `wait_for`, `paginate`, `idempotency_key` and other runner options;
- a capture whose name or path has no script form;
- a credential-named header or query parameter, dropped by name;
- a credential-named body field with a literal value, replaced by a variable of
  the same name;
- an `oauth:` reference, because the token endpoint is environment
  configuration;
- a request with no readable credential reference under a collection auth
  block, written with no-auth;
- a setup note an earlier import recorded for a script it did not translate,
  and a capture note for a stored value the step does not capture in a form
  export could write. A capture note whose capture was written is not a loss:
  a chained step that exports whole is `written`.

A request from the todo file is listed in `report.items` like a step, with
`check: "none"`, and `report.counts.without_a_check` says how many were
written. They are written in the collection's order as the import recorded
it: each goes before the first step that follows it in the collection, and
the steps keep the suite's own order. With no recorded order the steps come
first. Where an id is in both the suite and the todo file, the step is the
request. A request with no check has no test script; one that carries
translated tests, held back only by a variable with no value, keeps them. A
name nothing defined is written as `{{name}}` and not declared, so it comes
back as unresolved as it was.

The requests of the todo file that are not written are counted and named in
`report.collection_losses` with the file's name: those the import found more
wrong with than a missing check or a variable with no value; those changed
since the import, whose digest no longer matches the manifest; and all of
them when the import that wrote the file recorded nothing about which are
complete (import the collection again). A todo file or manifest that is not a
regular file, is reached through a link or is larger than 16 MiB is not
read, and the report says that its requests were not written.

`report.collection_losses` names suite-level losses such as `on_failure: stop`,
a recorded base URL variable name that was refused, a stack environment's
reference that has no auth block form when no request reports it, and
assertions that an import had inferred from saved examples, which a
collection can only hold as ordinary tests. `report.withheld_by_design` states
in every report what a collection never receives: API context notes and
observations, request evidence and recorded responses, and credential and
environment values. For a suite it also says when a base URL is written:
only when the imported collection itself held it and the stack environment
still points there.

### Saved requests

`--saved <stack>` exports every saved request bound to that stack, whatever its
environment, as a collection named `<stack> saved requests`. Folders come from
each request's `folder`, in the order `saved list` gives.

| Saved request | Collection v2.1 |
|---|---|
| canonical `path` | `{{baseUrl}}` followed by the path |
| `{"$input": "name"}` in a path, query, header or form field | `{{name}}` |
| `{"$input": "name"}` in a JSON body | `"{{name}}"` for a string input; bare `{{name}}` for a number, integer, boolean, object, array or null input, so the body is valid JSON once values are substituted |
| `{"$enum": value}` | the literal, which the contract declares |
| each declared input | a collection variable with no value, a `type` (`string`, `number`, `boolean`, or `any` for object, array and null) and a description giving the declared type, whether it is sensitive, and the environment variable a `source` names |
| `credentials` | an auth block that names the variable, as for a suite |

Inputs with the same name in different requests share one collection variable;
if their types differ its type is `any`. A saved request has no assertions, so
its item has no test script. A form body that binds a nested field is left out
with a reason. Files under `.sannr/requests/` that cannot be read as saved
requests are counted in `report.collection_losses`. No input value is read:
not from an input file, not from stdin, not from the environment variable a
`source` names.

A run joins the stack's base URL and the contract path with knowledge of how
the contract is mounted. Export reads neither, so `baseUrl` is yours to set:
the stack's base URL when the contract's paths sit below it, or only its
origin when the contract's paths already include the base path.

### Round trip

A collection imported with `import`, exported with `export postman` and
imported again gives a suite with the same steps in the same order, each with
the same method, path, query parameters, headers, body, auth reference,
assertions and captures, within the limits below. Provenance differs and is
not carried: an assertion the first import inferred from a saved example comes
back as a translated test, and a host the first collection held, in its URLs
or in a variable of any name, comes back as the value of the base URL
variable when it was imported with an environment
([the host a collection spelled out](#the-host-a-collection-spelled-out)),
and as a base URL variable with no value otherwise.

The requests the first import left in the todo file come back too, when they
are complete: the same todo entries, and with an environment named the same
saved requests, each with the same reference, id and document, and the same
values file. A request the importer could not convert (form data, Basic
authentication and the rest) is not exported and is named in the report.

With environment files the stack comes back as well. Import with
`--environment-file`, export, and import the exported file with the same
environment files: each environment has the `baseUrl`, `auth`, `envFile`,
`production` marking and `localVariables` it had after the first import. That
holds in a fresh project, and when the exported file is imported over the
original project, where the plan reports each environment as unchanged and no
filled-in line of a private file is touched. It holds when requests use more
than one credential and when the base URL variable is not called `baseUrl`.
One thing about the stack differs in a fresh project: its `title` is the
suite's name, because the exported collection is named after the suite and the
first collection's name is not carried. An existing stack keeps its title.
The product tests run the suite before and after against a loopback server and
compare what was sent. Without a stack environment to name, an inherited auth
declaration comes back on each request when the requests use different
references.

The same does not hold for every suite, because the importer reads less than
the exporter writes:

- A `basic:` reference, a form body and a string body that is not JSON are
  written for Postman, and the importer puts each of those requests in the todo
  file.
- A capture comes back as `capture` only under the importer's own conditions
  for a [chained request](#chained-requests), above all that a later request
  uses the variable. A capture nothing uses is written, and comes back as a
  quarantined script with a named, unverified capture prerequisite.
- An emptiness or length check that an import translated into one typed clause
  does not come back whole. `type` with `not_equals: []` or `{}`, and `type`
  with `length`, are reported instead of written. `type: "string"` with
  `not_equals: ""` is written as two statements and comes back as two clauses
  that assert the same.
- A credential variable is exported under the name of its reference. Where the
  first import renamed `{{ordersKey}}` to `ORDERS_KEY`, the exported file says
  `{{ORDERS_KEY}}`, which a Postman environment that defines `ordersKey` does
  not fill. A second import with those environment files gives the same steps
  and environments; its plan, and a comment in a private file it creates,
  name `ordersKey` as a variable typed secret that no request reads.
- A request exported with no readable assertion comes back in the todo file.
- A Postman path variable does not come back as one. The import writes its
  value into the path, or makes it a variable, and export writes what the
  suite holds: `/orders/1042` or `/orders/{{orderId}}`, never `/orders/:orderId`
  with a `variable` list.
- A request with no check that had an auth block of its own in the first
  collection comes back under the collection's block when its reference is the
  environment's, so the inherited-authentication note on its todo entry
  differs. What is sent is the same.
- An import with `--environment-name` of a collection that spells out one
  host writes relative paths, which export gives back under `{{baseUrl}}`
  with that host as the variable's value. Imported into a fresh project with
  `--environment-name` it gives the same environment, steps, saved requests
  and todo entries, and exported again from there the same bytes; imported
  over the original project nothing changes but the manifest's source digest.
  The host comes back under `{{baseUrl}}` whatever the first collection
  called it. Once the environment's `baseUrl` is changed by hand the export
  writes no value again, and a fresh project then needs an environment file
  that defines `baseUrl`. A collection that spells out several hosts keeps
  them, and comes back whole.
- A collection that spells out its host for some requests and gives others
  none (a URL with no host, or one that opens with a variable nothing
  defines) comes back in part. The requests with the host come back under
  `{{baseUrl}}` with the host as its value. The others stay in the first
  project's todo file, are left out of the exported file and are named in
  its report; writing them under the variable would have sent them to a host
  the collection never gave them.
- A host that a collection variable holds together with a path
  (`https://api.example.test/v2`) comes back differently depending on the
  second import. Imported with environment files, of which one does not
  define that variable, the environment's base URL is the whole value and
  the paths are short (`/ping`); the exported file imported with
  `--environment-name` gives the origin as the base URL and the path in
  every request (`/v2/ping`). The URL sent is the same; the second export is
  not byte for byte the first.
- A saved request's `stack` and id depend on the stack's name. In a fresh
  project that name comes from the exported collection's name, which is the
  suite's; where the first collection's name gave another stack name, pass
  `--stack`.
- The importer rebuilds step ids as lowercase slugs, so `Orders/Get Order`
  comes back as `orders/get-order`, and it does not know stacks: a step under
  `{{baseUrl_<stack>}}` comes back as an ordinary relative path.
- A base URL variable whose recorded name was refused is exported as
  `{{baseUrl}}`. Unless the environment files define `baseUrl` too, a second
  import into a fresh project then creates no environment, and says so.

## Capture directly from Postman

Importing a local export is offline. The separate, explicit
`./node_modules/.bin/sannr postman capture --out ../postman-corpus --budget 100`
command reads your Postman account through its API, using `POSTMAN_API_KEY` from
the process environment. It sends allowlisted GETs, refuses redirects and writes
a scrubbed local capture; it does not execute the APIs in your collections.
Review the capture before sharing it. See [network behavior](network-behavior.md)
for the destination, call budget, retries and distinction from local imports.

## Adapter limits

Bruno `script:pre-request`, `script:post-response`, settings and unsupported
test forms are quarantined with named reasons. They do not become approximate
assertions. Insomnia variants and their named refusals are described below.
Kong 1.x/2.x imports use pre-3.0 path semantics; Kong 3.x regex paths require
`~`. Credential branches such as `keyauth_credentials` are skipped.

Import is liberal with provenance. A request stays runnable when its own method,
URL, body and authentication can be expressed and it has a usable assertion.
Declared runtime variables remain templates; supplied environment values are
never saved. Collection or folder setup is an unverified prerequisite, not a
reason to withhold every request that inherits it. A quarantined script is
reported once at its owning level; steps may reference that loss.

An omitted credential header becomes a credential reference on a runnable step,
with a note naming the header. Configure the reference for its provider before
running it. No credential value enters the suite, todo file, report or knowledge.
Requests whose own body, URL or auth cannot be expressed remain in the todo file
with a named reason. This includes unsupported own authentication; a no-auth
request instead carries the explicit absence requirement described above.
Requests without a usable assertion also remain todo.

## Postman assertion coverage

A Postman test script is read one statement at a time and never run. A
statement becomes a clause only when the clause is red and green on the same
responses as the statement. Everything else is quarantined by name under the
`pm.test` it came from.

| statement | clause |
|---|---|
| `pm.response.to.have.status(200)`, `pm.expect(pm.response.code).to.eql(200)` | `{"status": 200}` |
| `pm.expect(pm.response.code).to.be.above(199)`, `.below(300)` | `{"status": true, "gt": 199}` / `{"status": true, "lt": 300}` |
| `pm.response.to.have.header("X")`, `pm.expect(pm.response.headers.get("X")).to.exist` | `{"header": "X", "exists": true}` |
| `pm.expect(pm.response.headers.get("X")).to.eql("v")`, `.to.include("v")` | `{"header": "X", "equals": "v"}` / `{"header": "X", "matches": …}` (literal escaped) |
| on a response field: `to.exist`, `to.not.exist` | `{"json": …, "exists": true}` / `false` |
| `to.eql(x)`, `to.equal(x)`, `to.not.eql(x)` with a string, number, boolean or `null` | `{"json": …, "equals": x}` / `"not_equals"` |
| `to.be.a("type")`, `to.be.an("type")` | `{"json": …, "type": …}` |
| `to.have.property("key")` | `{"json": "….key", "exists": true}` |
| a type, then `not.empty` | `{"json": …, "type": "array", "not_equals": []}`; `""` for a string, `{}` for an object |
| a type, then `lengthOf.at.least(1)` | the same clause as `not.empty`, for an array or a string |
| a type, then `lengthOf(n)` | `{"json": …, "type": …, "length": n}`, for an array or a string |
| a type, then `lengthOf.at.least(0)` | the type clause alone |

A response field is `pm.response.json()` followed by property names and
numeric indexes, or a variable declared from one (`const body =
pm.response.json()`). Parts of one chain are joined by `.and`; the typed rows
also accept `to.exist` in front, `to.have.property("key")` in front (the check
then applies to that key), Chai's linking words (`that`, `is`, `with`, `which`)
and a trailing message argument. The legacy forms `tests["name"] =
responseCode.code === 200` and `responseHeaders` comparisons translate as
before.

The typed rows put the type and the check in one clause on purpose. Emptiness
and length mean different things for a string, an array and an object, so
`not.empty` alone has no clause; `{"type": "array", "not_equals": []}` is "an
array, and not the empty one", which is what the chain asserts. The same check
with no type in its own chain translates only when an earlier statement of the
same `pm.test` function, or of the script's top level before it, asserted that
field's type as an array, string or object and no unrecognized statement ran in
between. A failed Chai assertion throws, so the later statement only ever runs
on a value of that type; the clause still carries the type.

Recognized assertions with no exact clause are quarantined with a reason that
names the form and never its arguments:

- `at.least`, `at.most` and `within` on a number: the suite has `gt` and `lt`
  and no inclusive comparison, and `gt` is not substituted.
- emptiness or length with no known array, string or object type.
- `lengthOf.at.least(n)` for `n` above 1.
- a response-time comparison: the suite has no timing target.

Such a statement only reads the response and compares it with literals, so the
statements after it still translate. Any other unrecognized statement, a loop
or a condition included, ends translation for later statements in that function
that read the response through a variable, because it may have reassigned it;
those are quarantined too. Loops over response arrays, conditions, raw body
text checks and schema validators have no suite equivalent.

## Chained requests

A Postman test script often stores a response field for a later request:
`pm.collectionVariables.set("thingId", pm.response.json().id)`, then
`{{thingId}}` in the next URL. Import turns that into the suite's own
hand-off. The storing step gets `"capture": {"thingId": "id"}` and each later
step that uses the variable gets `{thingId}`. The write is no longer
quarantined, and a later request that was blocked only by that undeclared
variable can become runnable if it has an assertion.

This happens only when the suite, run in collection order, gives every later
request the value Postman would have. All of the following must hold; if one
does not, both requests import exactly as they did before.

- The stored value is one response field: `pm.response.json()` followed by
  property names and numeric indexes, or a variable declared from one. A
  computed value, a header and the whole body are not.
- Every script in the collection that sets that variable is such a statement
  in a request's own test script, outside any condition or loop. A second
  writer anywhere (a pre-request script, a folder or collection script, an
  `unset`) leaves the variable alone.
- All of its writers use one Postman scope, and nothing narrower already
  defines the name: a `collectionVariables` write is not used when a supplied
  `--values` environment defines the name, and a `globals` write is not used
  when that environment or the collection defines it.
- No script in the collection picks the next request (`setNextRequest`,
  `skipRequest`), clears a variable scope, sets a variable under a computed
  name, builds code from text (`eval`, `Function`), or passes `pm`, `postman`
  or a variable scope around as a value.
- Every request that stores the variable is itself runnable.
- At least one later request uses the variable in its URL, a query value, a
  header or its JSON body. Requests before the first storing request are
  untouched.
- The name is a plain identifier of at most 64 characters, is not `baseUrl`
  and is not the first token of any URL.
- Neither the name nor any part of the field path looks like a credential
  (`token`, `secret`, `password`, `jwt`, `bearer`, `credential`, `session`,
  `cookie`, `signature`, `api_key`, `auth`, `otp`, `nonce`). Import does not
  carry credentials from one step to the next; a login token stays a
  credential reference you configure.

Where the suite differs from Postman, it fails by name instead of sending a
wrong request. A capture binds only from a 2xx response in which the field is
present; otherwise each later step that needs it is refused with
`UNRESOLVED_PLACEHOLDER` before anything is sent, unless the stack's own
variables define that name, or the environment's local file does and its
`localVariables` lists it. A capture also
binds when one of the storing step's assertions fails, where a `pm.test`
function would have stopped before its `set`; that step is already red.

The report lists each chain under `chains` (the variable, its Postman scope,
the storing steps with their response fields, and the steps that use it) and
counts them as `counts.chained_variables`; both are absent when nothing
chains. The prerequisite entries on both steps stay `unverified`, because
import ran nothing, and carry `executable: true` in the suite. Imported test
claims on a step that takes a captured value are not verified by a run, like
any step with a runtime variable.

## Credential reference names

An auth block usually holds a variable, not a credential. When a bearer token
or an API key value is exactly one variable, the imported reference is named
after it: `{{ORDERS_TOKEN}}` imports as `bearer:ORDERS_TOKEN`, and an API key
header `X-Orders-Key` whose value is `{{ORDERS_KEY}}` as
`header:X-Orders-Key:ORDERS_KEY`.

A reference in a committed file is an upper-case environment-variable name.
Any other spelling is rewritten to that form and the report says so:
`{{accessToken}}` becomes `ACCESS_TOKEN`, `{{orders-token}}` becomes
`ORDERS_TOKEN`. If two different variables in one collection would get the
same name, both keep the generic reference, because one environment variable
cannot hold two credentials. A Postman Vault reference (`{{vault:name}}`) is
named the same way and is never resolved; supply its value yourself.

A literal credential, an empty value, or text mixed with a variable has no
name to keep. The value is omitted and the reference is
`POSTMAN_BEARER_TOKEN` or `POSTMAN_API_KEY`, as before. Basic authentication
still goes to the todo file. The report lists each named variable under
`credential_references` (`variable`, `env`, and `renamed` or `vault` when they
apply); the field is absent when no auth block names a variable.

## Postman environments

A team on Postman keeps one environment file per deployment. Pass each export
and the import creates the stack's environments from them:

```sh
./node_modules/.bin/sannr import ./orders.postman_collection.json \
  --environment-file ./dev.postman_environment.json \
  --environment-file ./staging.postman_environment.json \
  --environment-file ./production.postman_environment.json --dry-run
```

`--dry-run` and `--json` show the plan and write nothing. Without them the
same plan is printed first and then applied. Environments are written
together with a suite or with saved requests: an import that leaves no
runnable request and no request it can save (`SUITE_EMPTY`) writes no
environment and no private file, and says so.

A collection that spells out its host has no environment export to pass.
`--environment-name <name>` names an environment for it instead, once per
environment. A name stands for an export with no variables and goes through
the same plan: `--stack`, `--production`, `--not-production` and
`--replace-edited` apply to it, and the production rule below is the same.
The two flags are not combined (`IMPORT_ENVIRONMENT_FLAGS_CONFLICT`).
Nothing is sent to any host, and no variable's value is printed: a base URL
is reported as set, changed or missing, and you read it in `stack.json`. The
files are Postman environment or globals exports as Postman writes them (the
Postman API's `{"environment": {…}}` wrapper is accepted). Insomnia and Bruno
environments are not read by this flag.

### What goes where

| From the environment file | Where it goes | Committed |
|---|---|---|
| the environment's name | a stack environment, lower-cased with anything but letters, digits, `.` and `_` turned into `-` (`Staging EU` becomes `staging-eu`) | yes |
| the base URL | `baseUrl` of that environment in `.sannr/stacks/<stack>/stack.json` | yes |
| the credential the collection's auth block names | `auth`, a reference such as `bearer:ORDERS_TOKEN`; never the value | yes |
| a variable Postman types `default` | its name on that environment's `localVariables` in `stack.json`, and one `NAME=` line in `.sannr/stacks/<stack>/local/<environment>.env`, which `envFile` points at | the name, yes; the line, no |
| any other variable (typed secret, no type, disabled) | a comment in that private file with the reason; it is not listed, so no request reads it | no |
| what each file defined, where each environment's base URL came from, and which requests have no host from it | `.sannr/stacks/suites/<suite>.environment-facts.json`: names, Postman types and enabled flags; per environment `base_url`, the source (`collection`, `environment` or `globals`) and a SHA-256 of the URL; `host_unknown`, the ids of the requests whose URL names no host or opens with a variable that is not the base URL variable; no values and no URL | yes |

The suite gains `"stack": "<stack>"`, so `sannr suite run <suite> --env
staging` reaches the stack the environments went to. `--stack <name>` chooses
that stack; without it the repository's default or only stack is used, or a
new one named from the collection when there is none. A repository with
several stacks and no default needs the flag.

### The base URL

The base URL variable is recognized by position, not by name: it is the
variable that opens a request URL (`{{baseUrl}}/orders`) and that a supplied
file defines. When several such variables open URLs, the one most requests
use is the stack's base URL variable, and a request that takes its host from
another one goes to the todo file with that reason, because a stack
environment has one base URL. A request that spells out a host goes to the
todo file too, with that host kept in its path: one step outside the stack's
origin would make the runner refuse the whole suite with
`ORIGIN_NOT_CONFIGURED` before sending anything.

When no supplied file defines a variable that opens a request URL, which is
always so with `--environment-name`, the base URL is the host most requests
spell out (ties go to the first in alphabetical order). Requests to another
host are left as the importer leaves them without environments, with that
host in their path, and none of them is written as a saved request. When the
collection spells out no host either, the environment is not created.

#### A request the collection gives no host

An import with environments attaches a request to an environment's base URL
only where the collection ties it there: its URL names the host that became
the base URL, or it opens with the base URL variable. Any other request with
no host of its own is not attached:

- a URL that is a path only (`/status`), a bare word, or empty;
- where the base URL is a host the collection spells out, also a URL that
  opens with a variable nothing gives a value (`{{baseUrl}}/orders` in a
  collection whose login request spells out another host).

With a test or without, such a request stays in the todo file with
`IMPORT_REQUEST_HOST_UNKNOWN`. It is not a suite step and not a saved
request, the import report names it and counts it, and nothing sends it. The
report's line about the todo file then says that a check does not make those
entries runnable, and each entry's own `todo` text says what does. Before,
such a request with a test became a step and was sent to the environment's
base URL with its credential.

To give those requests a host, give their URL one, or open it with the
variable an environment file defines: the base URL then comes from that
variable for every request under it. A request that names another host, or
opens with another variable, keeps the reason it had. An import with no
environment is unchanged.

The same holds where the import takes no base URL at all: no URL names a
host, and no supplied file defines a variable the URLs open with. Such an
import creates no environment and changes none, so the base URL its
requests would run against is one the stack already has, from an earlier
import or a person. The collection ties a request to it in one way only: its
URL opens with the one variable the collection's URLs open with
(`{{baseUrl}}/orders` where no URL opens with another one). A variable
counts here when the importer reads it as a base URL variable: `{{baseUrl}}`,
or a name the collection or a supplied file declares. Every
other request with no host of its own stays in the todo file with
`IMPORT_REQUEST_HOST_UNKNOWN` and the check it had. Where the collection's
URLs open with no variable, or with more than one, none is tied: an import
of a collection of paths only then has no runnable request and is refused
(`SUITE_EMPTY`, exit 1, a losses file that holds the entries). A URL that
opens with a name nothing declares is not counted: that request keeps
`IMPORT_REQUEST_HOST_VARIABLE`, and the requests under the one variable
that does count are tied as if it were not there. A request with a test and
the same request without one get the same answer.

That rule reads the collection and the flags and never the project. The same
import gives the same steps and todo entries in a fresh project, in one
whose stack has the named environment, and in one whose stack lacks it;
what differs is whether an environment exists for the steps and saved
requests to run against. Each entry's `todo` text says what would tie it:
a host in its URL, or the one opening variable. Before, every such request
with a test became a step, and where the stack had the environment
`suite run` sent it to that base URL with its credential.

An environment supplies the base URL when it defines that variable, enabled,
as an absolute `http` or `https` URL without user information, query or
fragment. References to other plain variables of the same environment are
followed, up to five deep. If the environment does not define it, the
collection's own constant is used, then a supplied globals file. An
environment with no usable base URL is reported and not created. A base URL
variable typed secret, defined twice, or shaped like a credential is refused
for that environment and never copied.

Which of these it was is recorded per environment in
`<suite>.environment-facts.json`: `base_url` holds the `source` (`collection`
for a host the requests spell out or a collection variable holds,
`environment` for the environment's file, `globals` for a globals file) and
`sha256`, a digest of the URL as resolved; it is `null` when the import
resolved none. The URL is not in the record. Beside it, `host_unknown` lists
the ids of the requests, with a test or without, whose URL names no host or
opens with a variable that is not the base URL variable: the base URL is
not the collection's word for where those go. Where the import resolved no
base URL, it lists the requests the import gave
`IMPORT_REQUEST_HOST_UNKNOWN`, and not the ones it tied by the collection's
one opening variable. `export postman` reads both to
decide whether [the host goes back into the collection](#the-host-a-collection-spelled-out):
only a `collection` host does, and only while none of those requests is in
the export.

### The private file

`.sannr/stacks/<stack>/local/<environment>.env` is the environment's
`envFile`, the local source the stack already reads. It gets one line for
each credential the references name and one for each variable on the
environment's `localVariables`, with nothing after the `=`, so filling it in
is all a run needs:

```
# Credentials, read by the credential references in stack.json and in imported steps.
ORDERS_TOKEN=

# Variables, read by {name} placeholders in this stack's requests. Each is named under "localVariables"
# for this environment in stack.json; a line that is not named there is not read.
tenantId=

# Defined in Postman and not usable from this file:
#   signingPhrase: typed secret in Postman
```

Every other name the Postman file defines is a comment with its reason, never
a line. Names from a globals file are treated the same way for every
environment that does not define the name itself.

The file is created with owner-only permissions and ignored by the rule
`/stacks/*/local/` in `.sannr/.gitignore`, which the import adds and which is
committed, so a teammate's clone ignores their file too. Inside a Git work
tree the import asks Git before writing and refuses with
`IMPORT_LOCAL_FILE_NOT_PRIVATE` if the path is tracked or not ignored. In a
file that already exists, no line is changed or removed: a later import
appends the names the file does not have, and a comment for a line whose
name it took off the list, so values you filled in stay.

`--copy-plain-values` copies values into that private file, and only into the
lines of listed names. A value is copied only when Postman types the
variable `default` (an export with no type is not treated as plain), the name
does not read like a credential, no credential reference uses it, the value
has no credential shape, and it is one line of at most 2,048 characters with
no unresolved `{{…}}`. In an existing file it fills a line that is still
empty and leaves a line you filled in alone. Values typed secret are never
copied anywhere.

### Which variables a request may read

A `{name}` placeholder reads a line of the private file only when the
environment's `localVariables` in `stack.json` lists that name; see
[stacks](stacks.md#the-local-file). The import writes that list, and it lists
a variable only when the Postman file says it is plain: enabled, typed exactly
`default`, with a name that can be written as `NAME=value`. It does not list:

- a variable typed secret, whatever its name;
- a variable with no type or with another type, such as `text` in an old
  export, and a collection variable that has no value, which has no type;
- a disabled variable;
- the base URL variable, and a name an auth block or a credential reference
  uses;
- a name that reads like a credential, and a `default`-typed variable whose
  value in the Postman file has the shape of a credential.

Each of those is reported by name with its reason, in the plan and in the
private file's comments, with the edit that lists one: add the name to
`localVariables` under that environment in
`.sannr/stacks/<stack>/stack.json`. That edit is yours to make. A name that
reads like a credential, or one a credential reference uses, is not read
even when listed. An environment that would list more than 1,000 names is
refused with `IMPORT_ENVIRONMENT_VARIABLE_LIMIT` before anything is written.

### Production

A production environment refuses writes (`PRODUCTION_WRITE_REFUSED`), and the
import never removes that protection on a guess. An environment is written as
non-production only when its host carries a sign of it: a loopback or private
address, a reserved test domain, or a label such as `dev`, `staging`, `test`,
`qa`, `uat`, `sandbox` or `preview` outside the registered domain. A name
alone is not enough when the host says nothing, because a file called Staging
that points at the live host is the mistake to catch. Everything else is
written with `production: true` and reported as not confirmed, with the two
flags that settle it:

```sh
./node_modules/.bin/sannr import ./orders.postman_collection.json \
  --environment-file ./eu.postman_environment.json --not-production eu-west
```

`--production <environment>` confirms it. `--not-production <environment>`
is the only way an environment with no non-production sign is written as
non-production. Both take the stack environment name or the Postman name.
An environment already in `stack.json` keeps its marking while its host is
unchanged.

### Importing again

A later import compares each environment with `stack.json`. If the import
wrote it and its `baseUrl`, `auth`, `envFile` and `production` are unchanged
since, the environment is updated. If you changed any of those by hand, or
the import never wrote that environment, those four fields are left as they
are: the plan lists the fields the import would have changed and names
`--replace-edited <environment>`, which takes the import's values for those
four fields and keeps every other key. Two files in one import that would
become the same stack environment are refused with
`IMPORT_ENVIRONMENT_NAME_CONFLICT`. A stack whose configuration cannot be
read is not written to.

`localVariables` is managed name by name, apart from those four fields.
Editing the list does not make an environment count as changed by hand, and
`--replace-edited` does not touch it. On every import:

- a variable that is now listable is added;
- a name the import added earlier is removed when the Postman file no longer
  offers it as a plain variable;
- a name the Postman file types secret comes off the list, whoever listed
  it, including on an environment whose four fields are left as they are;
- a name you added stays, unless the file types it secret;
- a name you took off stays off, and comes back only when you add it again.

When an import would change the credential reference an environment already
holds, the plan says so in words: the reference that would go and the one that
would come (`would remove bearer:ORDERS_TOKEN`, `would replace … with …`), and
how many of the suite's steps would then name a reference the environment does
not hold. Such a step is refused when it is run there
(`IMPORTED_AUTH_BINDING_REQUIRED`), so losing a reference can stop a suite that
ran before. The environment's reference comes from the collection's own auth
block, or from the requests when they all share one reference; a collection
with neither gives it none. For an environment left as it is because it was
changed by hand, the plan says the reference stays and what
`--replace-edited` would do to it. A reference is a scheme and variable names;
no value is printed.

Each addition, removal, kept name and name left off is in the plan, which
`--dry-run` shows and a real import prints before it writes. The import adds
nothing to the list of an environment whose `envFile` is not the private file
above, and says so; a name the file types secret still comes off. If you
list a variable that Postman types secret, the next import takes it off
again; retype it in Postman or add it back.

The report keeps every field and gains `environments`: one entry per file with
`environment`, `source_name`, `action` (`create`, `update`, `unchanged`,
`kept`, `skipped`, or `names-only` for a globals file), `changes` (field
names), `credential_reference` when an existing environment's `auth` is among
them (`action`: `remove`, `replace` or `set`; `from`; `to`; `applied`, false
for an environment left as it is; `steps`; and
`steps_without_matching_reference`), `base_url` (`variable`, `state`, `source`), `production` (`marked`,
`reading`, `basis`, `stated`, `confirmed`), `local_variables` (`listed`, a
count; `added`, `kept` and `declined`, names; `removed` and `not_listed`,
names with a `reason`; `next`, the edit that lists a name) and `local_file`
(`action`, `path`, `added`, `copied`). `environment.base_url_variable` names
the variable. None of them carries a value.

### Readiness

```sh
./node_modules/.bin/sannr import readiness --suite orders
./node_modules/.bin/sannr import readiness --suite orders --env staging --json
```

For each environment of the stack this reads the saved suite, `stack.json`
and the private file, and says which names are set on this machine, which are
missing, which lines are there and not readable, and which requests that
blocks. It needs no source file, sends nothing, writes nothing and prints no
value, so it can be read again after every edit of the private file, of
`localVariables` or of a saved request's values file. `--suite` may be omitted when one saved suite has an
environment record.

A variable is `set` when a request can take it now. It is `withheld` when the
private file has a value for it that is not offered: the environment's
`localVariables` does not list the name, a credential reference uses it, the
name reads like a credential, or the value has a credential's shape. It is
`missing` when there is no value; a missing name that is not listed says so,
because filling in the line would not be enough. A request that needs a
withheld or missing name counts as blocked. Other filled-in lines of the file
that nothing here uses and the environment does not list are named as not
read by requests.

Per environment the JSON form has `variables` (each with `name`, `kind`
`credential` or `variable`, `state` `set`, `missing` or `withheld`, `source`
`local-file`, `process-environment` or `stack-variables`, a `reason` when
there is one, `listed: false` and `next`, the edit that lists it, when the
name is not on `localVariables`, and `blocks`, the step ids), `set`,
`missing`, `local_file` (`path`, `state` and `unlisted_lines`, the names of
those other lines) and `requests` (`total`, `ready`, `blocked` with each
step's missing names). A step whose own credential reference differs from the
environment's `auth` is listed with `needs_reference`, and a step marked as
sending no credential (`auth: "none"`) on an environment that holds a
reference is listed with `needs_no_reference`: the runner refuses both
(`IMPORTED_AUTH_BINDING_REQUIRED`, `IMPORTED_AUTH_ABSENCE_REQUIRED`), so
neither counts as ready. `set` means a value is
present. It does not mean the API accepts it: nothing is sent.

When the import wrote saved requests, the report ends with them:
`saved_requests` has `total`, `ready` and one item per request with `state`
(`ready`, `not-ready` or `invalid`), `inputs` (`declared`; `missing`, the
declared inputs its values file does not hold; `wrong_type`, the ones whose
value there is not of the declared type; `undeclared`, a count of names in
the file the request does not declare, which a run refuses),
`missing_credentials` when its environment has no value for a credential it
needs, and `code` when the product no longer reads it as a valid saved
request. A values file is read for its names and the JSON type of each
value; no value is printed. For an import that left no suite file, pass
`--suite <name>`, or omit it when that import is the only one with an
environment record.

## Requests without a test

A suite step must carry a check, so a Postman request with no test and no
saved example goes to the todo file, and nothing sends an entry of that file.
When the import names an environment (`--environment-file` or
`--environment-name`), each **complete** request of the todo file is also
written as a [saved request](saved-requests.md): the product's form for a
request that is sent and looked at, with no assertion.

```sh
./node_modules/.bin/sannr import ./catalog.postman_collection.json --environment-name dev --dry-run
./node_modules/.bin/sannr import ./catalog.postman_collection.json --environment-name dev
./node_modules/.bin/sannr saved run catalog/list-items \
  --inputs-file .sannr/stacks/catalog/local/requests/catalog/list-items.inputs.json
```

The report counts three things: requests that are checked (suite steps),
requests saved to send, and requests that still need work, each of the last
with its reason. The todo file is unchanged by this: it still holds every
request that is not a step. Import sends nothing. Sending a saved request is
an observation, never a passed test: its result says `assertions: null` and
`saved_request.assertions: "not_run"`.

With neither flag an import writes what it wrote before, no stack and no
saved request, and its report says how many requests are complete and have
no check and names both flags. Insomnia, Bruno, Kong and curl imports are
not affected.

### Which requests

A request of the todo file is complete when the importer found nothing wrong
with it beyond a missing check or a variable that has no value at import, and
that variable sits in a path segment after the host, a query value, a header
value or a JSON body value. This is decided from facts the importer records
while it reads the request, never from the text of a reason. Anything else
leaves the request in the todo file only:

| Code | The request |
|---|---|
| `IMPORT_REQUEST_BODY_UNSUPPORTED` | has form data, a urlencoded body, a raw body that is not JSON, or a bare JSON string |
| `IMPORT_REQUEST_AUTH_UNSUPPORTED` | uses Basic or another authentication the importer does not convert, its own or inherited |
| `IMPORT_REQUEST_CREDENTIAL_HEADER` | carries a credential header no single reference covers |
| `IMPORT_REQUEST_SECRET_SHAPED` | has a name or value with a credential's shape, which was left out |
| `IMPORT_REQUEST_DUPLICATE_FIELD` | repeats a header or query name |
| `IMPORT_REQUEST_URL_UNSUPPORTED` | has user information in its URL, or a host that is not a URL |
| `IMPORT_REQUEST_HOST_VARIABLE` | takes its host from a variable nothing defines, from one that is not the stack's base URL variable, or names no host in a collection that spells out several |
| `IMPORT_REQUEST_OTHER_HOST` | spells out a host where the stack takes its base URL from a variable |
| `IMPORT_REQUEST_HOST_UNKNOWN` | names no host of its own and is not tied to the environment's base URL: its URL is a path only, a bare word or empty, or, where the base URL is a host other requests spell out, opens with a variable nothing gives a value; in an import that takes no base URL, every request but those that open with the collection's one opening variable. With a test or without, it is not sent there (see [a request the collection gives no host](#a-request-the-collection-gives-no-host)) |
| `IMPORT_REQUEST_SOURCE_UNSUPPORTED` | sits deeper in the collection than the importer reads |

A complete request is written only when the bound environment can send it as
the collection wrote it. Otherwise it stays in the todo file with one of
these:

| Code | Why it is not written |
|---|---|
| `IMPORT_REQUEST_NO_ENVIRONMENT` | no environment was named, or the import created none |
| `IMPORT_REQUEST_REFERENCE_MISMATCH` | its own credential reference differs from the environment's; an environment holds one reference |
| `IMPORT_REQUEST_NO_AUTH_BESIDE_REFERENCE` | it is marked "No Auth" and the environment holds a reference |
| `IMPORT_REQUEST_OTHER_ORIGIN` | it goes to a host other than the environment's base URL |
| `IMPORT_REQUEST_OUTSIDE_BASE_PATH` | its URL is not under the environment's base URL |
| `IMPORT_REQUEST_HOST_UNKNOWN` | its URL names no host, or opens with a variable this import cannot tie to the environment's base URL |
| `IMPORT_REQUEST_PATH_NOT_REPRODUCIBLE` | a literal part of its path would be encoded differently when sent |
| `IMPORT_REQUEST_LISTING_LIMIT` | the saved-request listing reads at most 500 files; requests are written in the collection's order until it is full |
| `IMPORT_REQUEST_KEPT` | a saved request no import wrote is already at its reference |
| a `SAVED_…` code | the saved-request format refused it: `SAVED_REQUEST_LIMIT` (more than 100 inputs or 128 KiB), `SAVED_HEADER_REFUSED` (`Host`, `Connection`, `Content-Length`, `Transfer-Encoding`, `Proxy-…`), `SAVED_REQUEST_FIELD` (a field name it cannot bind), `SAVED_OPERATION_NOT_DECLARED` (the stack's contract does not declare the method and path), `SAVED_BINDING_TYPE` (the contract types a parameter as something other than text; an imported path, query or header value is a string), and the others that format has |

Every document is checked by the saved-request format's own validation and
against the stack as the import would leave it, before anything is written,
and is then saved through the same path as `saved create`. No rule of that
format is changed for an import. A request whose variable has a value written
in the collection (`{{region}}` with a collection value) is a literal here,
because the importer writes that value inline, as it does in a suite step.

A complete request that carries translated tests, held back only by a
variable with no value, keeps them in the todo file; its saved request has
none. A request that stored a response value for later requests in Postman is
written, and the report says that a saved request stores nothing.

### The saved request

- **Stack and environment.** The stack is the one the environments went to.
  The environment is the stack's default after the import, or the one
  `--requests-environment <name>` names among the environments the stack
  would hold (`IMPORT_REQUESTS_ENVIRONMENT_UNKNOWN` otherwise). `credentials`
  is that environment's reference, or empty when it has none.
- **Reference.** `<suite>/<folders…>/<request>`, from the suite name and the
  item's id. Each part is made to fit the saved-request name rule: other
  characters become `-`, a part that does not start with a letter or digit
  gets `x` in front, and a part longer than 64 characters keeps 53 and gains
  `-` and 10 hex digits of its SHA-256. Beyond six folders the rest are joined
  into the sixth. Two items that arrive at one reference: the later one in
  the collection gains `-` and 8 hex digits.
- **Id.** `req-` and 32 hex digits of a SHA-256 over the stack, the suite name
  and the item id, so the same import writes the same bytes and a later
  import keeps the identity.
- **Path.** Relative to the environment's base URL, including a base URL with
  a path of its own. A segment that is one variable is a path input of that
  name. A literal segment that is a plain name stays. Any other literal
  segment (`42`, `2026-01`) is a path input whose value is the literal. A
  segment that mixes text and variables is one input with no value. With a
  contract bound to the stack, the path is the contract's declared path and
  each of its parameters takes what the collection wrote in that place.
- **Inputs.** Every value is an input; the document holds none. A value that
  is exactly one variable binds an input named after the variable, one per
  request wherever it appears. A literal binds an input named after its
  field: the location and the field path joined with `_` (`query_limit`,
  `headers_Accept`, `body_customer_name`, `path_segment_2`). Text that mixes
  in a variable binds one such input with no value. Query, header and path
  inputs are strings. In a JSON body, objects keep their structure down to
  their values, with keys in sorted order; a value is typed `string`,
  `integer`, `number`, `boolean` or `null`; a list of plain scalars is one
  `array` input and any other list keeps its structure; an object with a key
  the format cannot bind is one `object` input.
- **Sensitive.** A string input whose field or variable name reads like a
  credential, or whose value has a secret's shape, is `sensitive: true`, and
  no value for it is written. A value under a credential-named field of any
  type is not written either.
- **Content-Type.** The engine sends `content-type: application/json` for a
  JSON body itself, so exactly that header is not an input. Any other
  `Content-Type` is.

A request the collection gives no credential at all, neither an auth block
of its own nor an inherited one, runs under the environment's reference when
the environment holds one, as a saved request and as a suite step. Postman
sends such a request with no credential. The import report names each one
(`credential_not_in_collection` in `report.saved_requests`: `saved_requests`
and `steps`, ids, and `environments`, the ones that hold a reference) and
says it will be sent with that credential. A request marked "No Auth" is not
among them: it is refused beside a reference, as above.

### The values file

`.sannr/stacks/<stack>/local/requests/<reference>.inputs.json` holds one JSON
object, input name to value, with sorted keys. It sits under the same ignore
rule as the environments' private files, is written with mode `0600` in
`0700` folders, and only after Git has said the path is not tracked and is
ignored, which are the two things `saved run --inputs-file` asks. Outside a Git work tree that command accepts no file, so the report
prints the `--inputs-stdin < <file>` form instead.

It holds the literal values the collection gave. For a variable it holds a
value only with `--copy-plain-values`, and only when the bound environment's
file passes the same rule as for its private file: typed `default`, not
named like a credential, not shaped like one. It never holds a secret-shaped
value or a value for a credential-named field. An input with no value is
named in the report; a run without it is refused with `SAVED_INPUT_MISSING`
and the input's name, and sends nothing. Add the value to the file and run
again.

A literal the collection wrote is also in the todo file and, for a request
with a test, in the suite step, as it was before saved requests existed. The
saved-request document and the report never hold one.

### A collection with no test

With no test anywhere there is no suite to write, and without an environment
that is still `SUITE_EMPTY`: exit 1 and a losses file. With an environment
named and at least one request that can be saved, the import succeeds. It
writes the stack and its private files, the todo file, the saved requests and
their values files, the provenance manifest and the environment record, and
no suite file, no `import-losses.json` and no imported test knowledge.
`import readiness --suite <name>` and `export postman --suite <name>` work on
such an import; `suite list`, `suite run` and `verify` do not see it.

### Importing again

The same source and flags leave every file as it is, and the plan says
`unchanged`. For each saved request the plan says `created`, `unchanged`,
`updated` or left as it is:

- it is updated only when the file on disk is still what the last import
  wrote, by the digest in the manifest;
- one a person changed, or renamed (`SAVED_REQUEST_IDENTITY_EXISTS` in the
  report), is left as it is and named, with `sannr saved show <reference>` to
  read it and `sannr saved delete <reference>` to let the next import write
  it again;
- a saved request no import wrote at that reference is somebody's, and the
  request stays in the todo file (`IMPORT_REQUEST_KEPT`);
- one that an import of the same suite wrote for another stack, because this
  import names another `--stack`, is not overwritten: an edit keeps a saved
  request's identity, and the identity includes the stack
  (`SAVED_REQUEST_IDENTITY_MISMATCH`). Delete it, or import under another
  `--suite` name;
- one whose request is gone from the collection, has gained a test and become
  a step, or is now refused, is kept and named with `sannr saved delete
  <reference>` on every later import. Import deletes no saved request.

In a values file a value already there is never rewritten, a newly declared
name that has a value is added, and a name the request no longer declares is
removed, because a run refuses an undeclared name (`SAVED_INPUT_UNKNOWN`). A
values file that cannot be read as a JSON object is left alone and named.

### The report

`report.saved_requests`, in the printed report, in `--dry-run` and in
`--json`, is decided before the first write: `counts` (`checked`, `saved`,
`needs_work`, `complete_unchecked`); `stack` and `environment`, or
`environment_flags` when none is named; `items`, one per request that is not
a step, with `id`, `outcome` (`saved` or `needs-work`), `complete`, `reasons`
(codes), and for a saved one `reference`, `file`, `action`, `inputs_file`,
`inputs` (`declared`, and `without_value`, names) and `stores` (the names it
stored in Postman); `no_longer_planned`; `command`, one exact command that
sends one; and `note`, the sentence that sending is not a test. Names, paths,
counts and codes only.

## Capture: a check from what the API answered

A request with no test has nothing to check. Once it is a saved request it
can be sent, and that proves nothing the next day. `import capture` closes
the gap in two steps a person takes: **observe**, which sends one request
once and proposes a check from the shape of what came back, and **accept**,
which sends nothing and makes the request a suite step whose check is
labelled `observed`.

```sh
./node_modules/.bin/sannr import capture --suite catalog                 # list; sends nothing
./node_modules/.bin/sannr import capture --suite catalog get-item        # send one, see the check it suggests
./node_modules/.bin/sannr import capture --suite catalog --reads         # every read, in the collection's order
./node_modules/.bin/sannr import capture --suite catalog --accept obs-1f0c2a9b7d3e
./node_modules/.bin/sannr import capture --suite catalog --discard obs-1f0c2a9b7d3e
```

`--suite` is the import's name, as `import readiness` takes it, and may be
left out when one import here has left saved requests. Every form has
`--json`. `sannr import <collection>` itself still sends nothing: only this
command sends, only what was named, once each.

The word is used for one other thing in a suite. A step's `capture` field
stores a value of a response for a later step (see
[chained requests](#chained-requests)). `import capture` records nothing of
a response's values.

### What can be captured

A candidate is a request the last import wrote as a saved request, whose
entry in the todo file is still the one that import wrote, and that holds no
variable nothing defines (no `{{name}}`). Every other entry of the todo file
is listed as not capturable with its reason, and is never sent by this
command, also when it is named:

- the import did not save it: the reason is the import's own code
  (`IMPORT_REQUEST_BODY_UNSUPPORTED` and the rest), which the manifest now
  records under `unsaved`;
- it holds a variable nothing defines (`IMPORT_CAPTURE_VARIABLE_UNDEFINED`,
  with the names it needs). It stays sendable as a saved request once its
  values file has them;
- its todo entry was changed by hand (`IMPORT_CAPTURE_ENTRY_CHANGED`).

The bare command lists both sets, each request with its method and whether
it is a read or a write, and the observations that wait for a decision.

### What is sent, and when

- Only what is named: item ids, or `--reads` for every candidate whose method
  is `GET`, `HEAD` or `OPTIONS`, in the collection's order.
- A write (`POST`, `PUT`, `PATCH`, `DELETE`) only by its id, and alone. A
  command that names a write together with anything else sends nothing
  (`IMPORT_CAPTURE_WRITE_ALONE`). If any named item cannot be captured, the
  command sends nothing at all.
- Once each, as a suite step is sent, with nothing added: the credential
  reference must be the environment's, a `{name}` placeholder is filled from
  the environment's listed local variables, and a missing one refuses the
  request before it is sent (`UNRESOLVED_PLACEHOLDER`). A refusal is
  reported by its code.
- To the environment `--env` names, or the stack's default. A default that
  is marked production sends nothing unless `--env` names it
  (`IMPORT_CAPTURE_PRODUCTION_NOT_NAMED`). A write to a production
  environment stays refused (`PRODUCTION_WRITE_REFUSED`); this command adds
  no way around that.

### The proposal

The check is derived from the response as the engine keeps it in its private
run file, where secret-shaped strings are already replaced, and from nothing
else. The same response gives the same proposal.

- Only a 2xx response proposes anything. Any other status is reported and
  leaves nothing to accept.
- `{status: <observed>}` first.
- For a JSON object, one clause per field: `{json: <path>, type: <type>}`
  for a string, number, boolean, object or array, and `{json: <path>,
  exists: true}` for a field that was `null`. Top-level fields come first,
  then their children, then theirs, keys in sorted order at each level.
  Arrays get their type and are not entered: an index is not a stable name.
- Bounds: three levels of nesting and 25 clauses, the status included.
- A field is left out and counted by reason, never named: its key is empty
  or holds a dot, so no path reaches it; the values-free shape dropped it (a
  blank, overlong or secret-looking key, or more than 50 keys in one
  object); it is not a plain name (letters, digits, `_` and `-`, starting
  with a letter or `_`, at most 64); it lies below the third level; the 25
  are full; or its clause does not pass the suite's own validation and
  secret scan.
- A body that is a JSON array, number or boolean gets one clause on the
  whole body (its type). A body that is not JSON, or no body, proposes the
  status alone.

No value of the response and no header check is ever in a clause.

### Nothing is committed before accept

Observing writes two private files: the engine's run file, and one pending
record at `.sannr/stacks/<stack>/local/captures/<observation>.json` (mode
`0600`, under the same ignore rule as the environments' private files, and
only where Git says the path is not tracked and is ignored). The record
holds the observation's id, the import and item, the digest of the todo
entry as sent, the environment, the method and path as the todo file writes
them, the status, the proposed clauses, what was left out, the run id, the
time and whether the engine recorded shared context. No response value is in
it. The output shows the same, and the exact commands to accept or discard.

### Accept and discard

`--accept <observation>` sends nothing. It refuses, changing nothing, when
the pending record is missing (`IMPORT_CAPTURE_NOT_FOUND`) or is not one
this command wrote (`IMPORT_CAPTURE_UNREADABLE`), when the todo entry no
longer has the digest that was sent (`IMPORT_CAPTURE_ENTRY_CHANGED`), or
when the item is already a step (`IMPORT_CAPTURE_ALREADY_STEP`). Otherwise:

- the request becomes a suite step at its place in the collection's order,
  with the proposed clauses as `expect` and `assertion_provenance`
  `observed` for each, through the same validation and secret scan as
  `suite save`. When the import had no check at all, this creates the suite
  file, and `suite list` then lists it;
- its entry leaves the todo file;
- the provenance manifest records, under `observed`, the environment, the
  day, the run and the status for that item;
- the pending record is removed.

`--discard <observation>` removes a pending record and nothing else.

### The label

`assertion_provenance` has three values. `translated`: the check is a test
the collection's authors wrote. `inferred`: it was read from a saved example.
`observed`: capture saw the API answer this way on one day, and a person
accepted it. An observed check says the API still answers as it did then. It
never becomes an imported test claim and is never delivered to an agent as
`known.from_tests`. The import report and `import readiness` count observed
checks apart from translated ones (`counts.assertions_observed`,
`observed`).

### Importing again

An import rewrites the suite from the source, so it carries an accepted step
over by itself:

- while the source request is what it was when observed (the same todo
  entry, by digest), the step is kept with its observed check;
- if the source request changed, the entry goes back to the todo file
  without the check, and the report names the item and says the check was
  observed for an earlier form;
- if the collection now has a test for the request, that test is the check
  and the report says the observed one was replaced.

In each case the request's saved request stays as it is, and is not reported
as no longer planned. `report.observed` lists `kept`, `stale`, `replaced`
and `gone`, ids only.

When an import ends with no checked request at all, there is no suite to
write, because a suite cannot be empty. If a suite file of that name exists,
the import removes it only when it can show that an import or an accepted
capture wrote exactly that file: each of them records the SHA-256 of the
suite file it writes in the manifest (`suite_sha256`), and the file is
removed only while it still has that digest. A suite that still ran the old
steps would say the opposite of the report. Any other file is left byte for
byte: one a person saved, one from before the digest was recorded, or one
changed since it was written. The report then says that a suite file of
that name is there, that no import or accepted capture is on record as
having written it or that it was changed since, that it is left as it is,
and which requests now back in the todo file are still steps in it
(`report.suite_file`: `action` `remove` or `keep`, `reason`,
`still_steps`). The dry run says the same.

An import that does produce a checked request writes the suite file from
the source, as it always has, and so replaces a suite of the same name
whoever wrote it.

### Export and the way back

Export writes an observed clause as a test whose name begins `Observed by
Sannr: `, counts no loss of provenance for it, and says in its report
(`observed_checks`) that the day and the run it was observed on are not
carried. The importer reads a test whose name begins with that marker back
as `observed`: the request is a step, and no imported test claim is made of
it. Tests without the marker, and inferred assertions, behave as before.

### API context

When the stack has a bound contract and the request matches one of its
routes, the engine records the observation for that operation as it does for
any run, when the request is sent. Capture says so and records nothing a
second time. Read it back with `sannr show "<METHOD /path>" --stack <stack>
--human`, with the path as the contract writes it (`GET /items/{itemId}`):
it shows the retained response, its status and the run file it came from.
When the stack has no contract, nothing is written to the
shared knowledge file (`CONTRACT_NOT_BOUND`, the engine's own rule: a raw
path can hold private identifiers); the observation is in the private run
file and in the manifest record.

## Converting what an import left

An import leaves every script it could not state exactly in quarantine. One
command lists them for a suite, so a coding agent or a person can finish the
conversion by hand:

```sh
./node_modules/.bin/sannr import conversions ./collection.json --suite smoke
./node_modules/.bin/sannr import conversions ./collection.json --suite smoke --json
```

It reads the collection again. It writes nothing, sends nothing and runs no
script. The provenance manifest stores a digest and no path, so the source
file is named on the command line; `source.saved_import` says whether it
`matches` the import saved for that suite, `differs` from it, or whether there
is `none` yet. Pass the same `--suite` and `--values` as the import.

Each entry has:

| field | meaning |
|---|---|
| `item` | the step id; `null` for a folder or collection script, which carries `scope` and, for a folder, `folder` |
| `step` | `suite` or `todo`: where that request landed |
| `event` | `test`, `prerequest` or another Postman event |
| `test` | the `pm.test` the statement sits in, or the call it makes when it is outside any test; `null` for a script that is not a test script. Redacted like every label |
| `kind` | `assertion`, `control`, `variable`, `setup`, `flow` or `other` |
| `reason` | why it was left, in the words of the import report |
| `source.pointer` | a JSON Pointer to the script in the source document, for example `/item/0/item/2/event/1/script/exec` |
| `source.lines` | the first and last line of the statement inside that script, counted from 1 |
| `source.sha256` | a digest of the statement, or of the whole script for an event that is not read statement by statement |

The listing also carries `guidance` for each kind present, `constructs` (the
selectors, operators and step fields a suite has) and `not_expressible`: what
no step can say. That list is per-element loops, conditions, inclusive
comparisons, computed expected values, response time and size, raw text of a
non-JSON body, schema validation, values computed before a request, run-order
control and requests sent from a script. Those belong in the repository's own
tests.

No script text is printed, so a literal inside a script cannot reach the
output; open the source at the pointer. The command reads Postman v2.1 JSON
and v3 YAML. Any other format is refused with
`IMPORT_CONVERSIONS_UNSUPPORTED_SOURCE`; its import report still names each
quarantined script.

## Bruno assertion coverage

A Chai chain in a `tests` block asserts something about one target. A suite
clause names its target explicitly, so a chain is translated only where the
resulting clause asserts what the source asserted. A recognized chain that
cannot address its target is quarantined by name under the test it came from;
it is never retargeted and never counted translated.

| chain | status target | header target | json target |
|---|---|---|---|
| `to.equal(200)`, `to.eql`, `to.eq` | `{"status": 200}` (three digits only) | `{"header": …, "equals": …}` | `{"json": …, "equals": …}` |
| `to.not.equal(500)`, `to.not.eql` | `{"status": true, "not_equals": 500}` | `{"header": …, "not_equals": …}` | `{"json": …, "not_equals": …}` |
| `to.be.above(199)`, `to.be.below(300)` | `{"status": true, "gt": 199}` / `{"status": true, "lt": 300}` | quarantined | `{"json": …, "gt"/"lt": …}` |
| `to.exist` | quarantined | `{"header": …, "exists": true}` | `{"json": …, "exists": true}` |
| `to.include(…)`, `to.contain(…)` | quarantined | `{"header": …, "matches": …}` (literal escaped) | `{"json": …, "matches": …}` (literal escaped) |
| `to.match(/…/)` | quarantined | `{"header": …, "matches": …}` | `{"json": …, "matches": …}` |
| `to.be.true`, `to.be.false`, `to.be.null` | quarantined | quarantined | `{"json": …, "equals": …}` |
| `to.have.length(n)` | quarantined | quarantined | `{"json": …, "length": n}` |
| `to.be.a("type")` | quarantined | quarantined | `{"json": …, "type": …}` |

In `{"status": true, …}` the `true` is the selector, never a comparison: the
clause targets the response status and the operator beside it carries the
expectation. The positive form keeps its sugar, `{"status": 200}`.

A quarantine reason names the chain form and the target it could not address,
for example `be.true has no exact suite operator on a status target; not
approximated`. It never repeats the chain's argument, because an argument can
carry a value.

Quoted predicate arguments must be one complete literal. Compound forms such
as `not.equal("bad").and.not.equal("worse")` are quarantined, never flattened
into one comparison or counted as translated. The loss names the form, for
example `not.equal() requires one fully consumed supported literal argument;
compound expressions and unsupported literals are not translated`.
Single literals preserve punctuation and semicolons. Escaped quotes,
backslashes, standard control escapes, `\0` without a following digit,
`\xHH`, and `\uHHHH` are decoded before comparison; other escape syntax is
quarantined. Scalars are case-sensitive `true`, `false`, `null`, or finite
decimal numbers. Undefined, ambiguous leading-zero numerics, and negative
zero are quarantined because they cannot be persisted as the same supported
expectation. Source expressions are never evaluated. Unparsed assertions
remain named losses even when another assertion in the test translates.

In a declarative `assert` block, `gte` and `lte` are quarantined as `gte/lte
have no exact suite operator; not approximated as gt/lt`. The suite has no
inclusive comparator, and translating `count: gte 1` as `gt 1` would fail a
passing API at exactly the boundary the author cared about. `eq`, `neq`, `gt`,
`lt` and `contains` are unaffected; `res.status` accepts `eq` with a
three-digit code as before.

`sannr import` accepts Postman v2.1/v3 and Bruno inputs. Every
import writes a suite only for steps with a translated or inferred assertion;
the adjacent `.todo.json` names every gap. The report counts omitted secrets,
translated versus inferred claims, quarantined scripts, and modern versus
legacy dialect coverage.

Scripts are never executed during import. External environment values are never
written to suites, reports or knowledge. Nonempty constants authored in the
collection may resolve its declared URL variables. Empty path variables retain
their templates and are reported unresolved; they never collapse into empty path
segments. Declared inputs can remain runnable templates; an input absent from
both collection declarations and supplied environment names remains needs-work.
At execution, a missing
runtime value refuses the step before sending a request.

Multiple source origins retain their own absolute request paths. The client
requires those origins to be explicitly configured, with their own credentials,
before execution; import does not grant access or write host configuration
unless `--environment-file` is given. A declared base-URL variable uses the
explicitly configured default provider and remains an unverified prerequisite.
Without `--environment-file`, import does not infer its provider identity from
an environment value; with it, the base URL each environment file defines is
written to that stack environment as described under
[Postman environments](#postman-environments).

The construct ledger classifies source script units as translated,
named-unsupported or not-applicable, including inherited events. A successful
status check does not verify unsupported order, setup, timing or schema checks.

**Insomnia adapter reference:** v4 and v5 YAML and JSON exports go through the
Insomnia decoder. Insomnia scripts are never executed.

Insomnia v5 `collection.insomnia.rest/5.0` documents import their folder/request
tree through the v4 intermediate. Folder headers and authentication are composed
onto child requests; saved response statuses become `inferred` assertions. The
`afterResponse` and `preRequest` script names are reported as quarantined and
never executed. `spec.insomnia.rest/5.0` documents use the same collection tree
when one is present and additionally report the wrapped OpenAPI document's kind,
version, and title; the OpenAPI contract is not imported by this command.

`environment.insomnia.rest/5.0` documents produce no requests or todo items.
They retain each environment and sub-environment name plus variable names only;
values, including secret-shaped values, never cross into the result. Their
`source_kind` is `insomnia-v5-environment`. `mcpClient.insomnia/5.0` and typed
Insomnia documents without a request tree fail with
`INSOMNIA_UNSUPPORTED_DOCUMENT` and their type. Unrecognized documents fail
with `INSOMNIA_DOCUMENT_UNRECOGNIZED`.

Spec-only Insomnia v5 documents import zero requests and retain the wrapped
OpenAPI kind, version, and title as a report fact. Parsed YAML duplicate-key
warnings remain on the non-enumerable `yamlWarnings` channel; importers do not
copy them into loss reports. Kong 1.x and 2.x declarative files are supported
with pre-3.0 path semantics; Kong 3.x regex paths require the `~` prefix.
OpenAPI input to the Kong importer fails as `KONG_OPENAPI_DOCUMENT` and points
to `sannr init`/`sannr learn`.
