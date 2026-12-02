# Sannr API stacks

A stack names one API integration. Its environments share one knowledge file;
other stacks have separate credentials, contracts, notes and observations.

`sannr stacks` also lists the packaged, read-only `sannr-feedback` stack. Read it
with `sannr show --stack sannr-feedback`. It does not become the repository's
default, appear in repository API maps, or inherit repository credentials.
Its two public operations, contract and day-one notes ship with the package;
repository files cannot replace them. Request evidence stays in the repository's
private evidence directory. [Feedback sends](feedback.md) have a separate
ask/allow/never policy and never run automatically.

```sh
sannr stack add billing --base-url https://billing.example.test/v2 --auth bearer:BILLING_KEY --contract billing.openapi.json --env production
sannr stacks --json
sannr request GET /users --stack billing --env production --expect-status 200
sannr show 'GET /users' --stack billing
sannr note 'GET /users' 'An authored integration lesson.' --stack billing
```

`stack add` copies a project-local contract into the stack folder. It refuses
existing names and unsafe paths. Fresh `init --contract <path>` or
`start --contract <path>` creates the first stack from the contract title,
with a trailing “API” removed before slugging. `--stack <name>` chooses its
name instead. A contract's first absolute HTTP server supplies the initial
base URL. Without one, setup inventories the contract with no environment;
add the real environment to `stack.json` before making requests.

Without a contract, a fresh `connect --base-url <url> [--stack <name>]
[--auth <scheme:VAR>] [--env <name>]` creates the first stack exactly as
`stack add` would, and a bare `connect` creates it for the one public API the
code calls (named from the host: `api.stripe.com` becomes `stripe`; colliding
names get `-2`, `-3`). Several or no detected APIs create nothing and list
`stack add` commands; loopback and private hosts are never chosen. These run
only while the repository has no stack.

| Path | Contents |
| --- | --- |
| `.sannr/stacks/<name>/stack.json` | API configuration, environments and credential references. |
| `.sannr/stacks/<name>/sannr.json` | Committed knowledge for this API only. |
| `.sannr/stacks/<name>/origin.json` | The stack's origin: one identifier, generated once and never rewritten. Commit it with the stack. |
| `.sannr/stacks/<name>/local/<environment>.env` | Private values for one environment, written by `import --environment-file`; ignored by Git. |
| `.sannr/evidence/<name>/` | Private request evidence for this stack. |
| `.sannr/defaults.json` | Optional project defaults, including `default_stack` and `holdWritesForNotes` (`false` stops holding writes for unread notes; 0.1.0-beta.1 refuses this key, so commit it only once every client is this version or later). |

A stack can have an `origin`: a UUID stored in `origin.json` beside its
`stack.json` and shown by `sannr stacks --json`. It gets one in exactly two
ways:

- When this version creates the stack, with `stack add`, `connect`,
  `init`/`start` with a contract, or an `import` with `--environment-file`
  or `--environment-name` that finds no stack under the name: a random UUID,
  so two stacks created separately have different ones. An import that
  changes a stack that already exists leaves its origin as it is, including
  none.
- When `stack import` installs it: its source's origin (see the import
  section below). Copies of one source stack, such as two imports under
  `--as`, and forks of the repository that holds it share that origin.

Once stored, an origin is only read: later reads, notes, reviews and `stack
move` (which carries an operation into another stack) leave it as it is.
Commit `origin.json` with the stack; a clone that receives `stack.json`
without it has no origin for the stack.

A stack with no origin keeps none, and `stacks --json` shows `"origin": null`
for it. That is every stack created before this version, every stack
`migrate` produces from an older layout (they are existing stacks in a new
place), and a stack imported from a source that has none. No write, review,
retirement, fact, `stack move`, `migrate`, read or MCP call gives one, and
this version offers no command to give a stack an origin.
The packaged `sannr-feedback` stack has one fixed origin.

The origin is not a `stack.json` key: earlier versions refuse unknown keys
there, and they ignore `origin.json`. `origin.json` is a stack metadata name
like `stack.json` and `sannr.json`: `stack add`, `init`/`start --contract`
and `migrate` refuse a contract with that file name, including case variants
such as `Origin.json`, on every platform
(`STACK_CONTRACT_INVALID`, or `MIGRATION_CONFLICT` for a migration). A stack
whose contract an earlier version already copied under that name keeps
working as before and has no origin (`null`); its contract is not renamed or
moved.

Graph manifests, graph snapshots, suites and the audit baseline retain their
repository-level locations. Stack names match `^[a-z0-9][a-z0-9-]{0,62}$`;
`suites` is reserved. `unsorted` is an ordinary stack name.

```json
{
  "v": 1,
  "name": "billing",
  "title": "Billing API",
  "default_environment": "production",
  "contract": "billing.openapi.json",
  "environments": {
    "production": {
      "baseUrl": "https://billing.example.test/v2",
      "auth": "bearer:BILLING_KEY",
      "envFile": "~/.config/example/billing.env",
      "production": true
    },
    "staging": {
      "baseUrl": "https://staging.billing.example.test/v2",
      "auth": "bearer:BILLING_STAGING_KEY",
      "contract": "billing.staging.openapi.json",
      "contractPathPrefix": "/v2"
    }
  }
}
```

Contract paths resolve from the stack folder and must remain inside the
project, without symlink traversal. An environment contract overrides the
stack contract. Auth fields accept variable references such as `bearer:KEY`,
never credential values. Configured environment files are read at request
selection; one stack's credentials do not become another's. Production write
protection still applies. Unknown configuration keys refuse by name; `cli`
and `mcp` are reserved and ignored with a doctor note.

## The local file

An environment's `envFile` names a file of `NAME=value` lines that stays on
the machine. A relative path resolves from the stack folder; `~/` is the home
directory. Two things read it, at the moment a request is made:

- **Credential references.** `bearer:ORDERS_TOKEN` takes `ORDERS_TOKEN` from
  the process environment or from this file. A credential's line is named in
  upper-case letters, digits and `_`.
- **`{name}` placeholders** in a request path, parameters, headers, body or
  assertions, for the names the environment lists under `localVariables` and
  for no other line. A placeholder resolves from a capture first, then from
  the environment's committed `variables`, then from a listed line of this
  file. A step whose placeholder none of them defines is refused with
  `UNRESOLVED_PLACEHOLDER` before anything is sent.

```json
"staging": {
  "baseUrl": "https://staging.billing.example.test/v2",
  "auth": "bearer:BILLING_STAGING_KEY",
  "envFile": "local/staging.env",
  "localVariables": ["region", "tenantId"]
}
```

`localVariables` holds names and never a value. It is what opens a line of
the file to a placeholder, and nothing else does: without the key, with an
empty list, or for a name that is not on the list, the line is not offered
and the step is refused exactly as if the line were absent. This holds for
every `envFile`, including one you kept before the stack existed, such as
`~/.config/example/billing.env`. Until a name is listed, credential
references read that file as before and no placeholder reads any of it.

The list takes at most 1,000 names. A name is letters, digits, `_`, `.` and
`-`, begins with a letter or `_`, and appears once. Any other value refuses
the stack with `STACK_CONFIG_INVALID` and names the environment. A release
that does not know the key refuses the stack with `STACK_KEY_UNKNOWN` and
names `localVariables`, so everyone who uses the stack needs a release that
has it.

Listing a name does not turn a credential into a variable. A listed line is
still not offered when a credential reference of the stack or of the step
uses its name, when the name reads like a credential (for example
`authorization`, or a name that contains token, secret, password, jwt,
bearer, credential, session, cookie, signature, api key, otp, nonce, or auth
as in `oauth`), or when its value has the shape of a credential. Such a step
is refused the same way.

Those three checks are a list of words and shapes, and they do not know every
credential: a password kept under a name such as `PIN` or `DB_PASS` passes
them. The list is the control. A line you list is sent to that environment's
host by any step that names it, so list only names whose values may appear in
a URL, and keep credentials in references.

A value a placeholder takes is a request input from then on. It is sent to
the host. The request as sent is kept in private evidence under
`.sannr/evidence/<name>/`, and its path in the usage log on your machine.
Command and tool output show the step as written, with the placeholder, and
show the value only where the API's response repeats it. No committed file
receives the value. When the request matches a contract route, the stack's
knowledge file records the evidence file's path and SHA-256, as it does for
every request.

`sannr import <collection> --environment-file <postman-environment.json>`
creates environments, their local files, their `localVariables` and the
ignore rule from a team's Postman environment exports, and
`sannr import readiness` reports per environment which names are missing,
which lines are not listed, and which requests that blocks. See
[Postman environments](imports.md#postman-environments).

Explicit `--stack`, a tool's `stack`, or a suite step's `stack` wins selection.
`upstream` is a compatibility alias for one release, named in the response.
Otherwise an absolute URL must match exactly one configured stack by origin
and segment-bounded base path. Two matches return `STACK_AMBIGUOUS`; no match
returns `ORIGIN_NOT_CONFIGURED`. A relative path uses `default_stack`, or the
only stack. With several stacks and no default it returns `STACK_REQUIRED`.
Each refusal occurs before traffic. Set a default with, for example,
`{"default_stack":"billing"}` in `.sannr/defaults.json`.

`--env`, the tool's `environment`, or `API_ENV` selects an environment inside
the resolved stack. An unknown environment returns `ENVIRONMENT_NOT_FOUND`
and names that stack's environments; it never falls back to another API.
Without an override, `default_environment` applies. MCP descriptions list
stacks at startup, and dispatch reads the current files on every call. New
stack registrations do not pin `API_ENV`, `API_CONFIG` or `API_CONTRACT`.

Successful contract-bound calls retain structural observations in the selected
stack and evidence in its private folder. Observation identities include the
stack name. Evidence linking stays inside that folder. A stack without a
contract can make requests and retain private evidence; its response names
`CONTRACT_NOT_BOUND` and no shared operation context is captured. An observed
response remains distinct from passed assertions or execution verification.
`doctor` reports configuration, contracts and credential availability for
each stack/environment; use `--offline` to inspect without requests.

Existing single-store repositories keep read access in this release. Requests still
execute and retain private evidence, while shared capture reports
`STACKS_MIGRATION_REQUIRED` with `sannr migrate --dry-run`. Authored notes and
`learn` require migration too. Follow the [migration guide](layout.md#migrate-an-existing-project):
preview, select explicit environment splits if needed, apply, then reconnect.
Unassigned operations retain their notes in `unsorted` until `stack move`
files them. Do not manually move knowledge to bypass the refusal.

Requests return saved notes from the resolved stack only, including APIs
mounted under a base path. `show --stack <name>` lists that API's
operations and notes; add an operation for its detail. `context query --stack <name>`
retrieves scoped context without borrowing the default stack's notes.

The managed instructions in `AGENTS.md` (and in a `CLAUDE.md` that does not
import `AGENTS.md`) have one section per stack: default first, then
alphabetical. Each section names the environments and contract state, the
number of stack facts, and an index of the operations that hold saved notes or
scoped observation lessons, each with its count. No note, stack fact or lesson
text is written into the block. The index lists at most 20 operations per stack
and 60 in total; omitted counts name the exact `show --stack` command.
`unsorted` reports its operation count and the `stack move` command. A
closing section names the retrieval paths (`api_note_context` with `operation`
or `search`, `show --stack <name> "<METHOD /path>"`, `context search "<text>"`)
and how many reference files are registered, with the `reference list`
command. Paths and titles are person-written text and stay out of the block;
they appear in `reference list` and in lookup results. An operation identifier
that holds a machine-local path, a credential shape, or a control or format
character (bidirectional controls included) is withheld from the index and
counted.

Notes reach an agent with the request that needs them (`known`), or through
one lookup by topic when no call is being made:

```sh
sannr context search "refund" [--stack <name>] [--limit <n>]
```

It searches operation notes, stack facts, shared account facts, scoped
observation lessons and registered reference files across every stack unless
one is named. Every word of the text must appear; when no entry holds every
word, it falls back to entries holding some of the words (ignoring words
shorter than three characters and common function words), ranked by how many
distinct words each holds (`matched_words`), and `match_mode` is `some-words`
with a sentence saying so. Otherwise `match_mode` is `all-words`. It returns at most 10
matches by default (`--limit` up to 100), each with its stack, operation or
scope, review label and evidence class, plus a total, an omission count and the
command that shows the rest; when more matches exist than the largest
`--limit`, `beyond_limit` counts them and the text says to narrow the query. It
reads local files only and sends no request. It searches this repository's
stores only: when the repository has granted providers or private account
facts, the result's `not_searched` names them, so an empty answer does not
mean nothing is saved anywhere. A reference registry this version cannot read
does not stop the lookup: `reference_registry_problems` names the problem,
an unreadable entry is skipped on its own and note matches still return.
The MCP equivalent is `api_note_context` with `search` in place of `operation`.

Register a local file as a reference so the lookup can search it:

```sh
sannr reference add docs/partner-runbook.md --title "Partner runbook" [--stack <name>]
sannr reference list
sannr reference remove docs/partner-runbook.md
```

The registry is `.sannr/references.json`, committed, and holds only the path,
title and stack, never the file's text:

```json
{ "v": 1, "references": [ { "path": "docs/partner-runbook.md", "title": "Partner runbook", "stack": "orders" } ] }
```

A registered path is repository-relative, stored with forward slashes, and must
resolve after links are followed to a regular UTF-8 text file of at most 256 KiB
inside the repository. It may not be under `.git/` (`REFERENCE_PATH_GIT`), in a
folder the product keeps private or ignores (`.sannr/evidence/`,
`.sannr/feedback/` and whatever `.sannr/.gitignore` names;
`REFERENCE_PATH_PRIVATE`, decided by file identity rather than spelling), a
dotenv-style file (`.env`, `.envrc`, `.env.*`, `*.env`; `REFERENCE_PATH_DOTENV`),
a file the product writes under `.sannr/` (stores and other JSON, the
registry, configuration, the generated README, skills, saved requests;
`REFERENCE_PATH_PRODUCT`; a hand-written Markdown file elsewhere under
`.sannr/` is allowed), a file with more than one hard link
(`REFERENCE_HARD_LINK`), a path that itself looks like a credential
(`REFERENCE_PATH_SECRET`, exit 2), a second spelling of a file already
registered (`REFERENCE_DUPLICATE`), or a path the repository's Git ignore
rules ignore, checked for both the registered spelling and the file it
resolves to (`REFERENCE_PATH_IGNORED`; not checked when Git is unavailable). These checks run at registration and again
at every lookup. Other refusals:
`REFERENCE_PATH_ABSOLUTE`, `REFERENCE_PATH_ESCAPES`, `REFERENCE_LINK_OUTSIDE`, `REFERENCE_NOT_FOUND`, `REFERENCE_NOT_FILE`,
`REFERENCE_NOT_TEXT`, `REFERENCE_TOO_LARGE`, `REFERENCE_TITLE_INVALID`,
`REFERENCE_STACK_UNKNOWN` and `REFERENCE_CAPACITY_REACHED` (100 references)
exit 1; `REFERENCE_SECRET`, a credential-shaped value in the file, exits 2 and
registers nothing; it uses the shapes the note scanner refuses, run line by
line in bounded windows.
`reference list` reads a registry with bad entries and names them under
`problems`; `reference remove <path>` drops one entry even while another is
malformed. When a refresh of the managed block fails, `reference add` and
`remove` exit 1, as `note` and `stack add` do. `reference remove` drops every
entry that matches the path, and matches a malformed entry by the exact path
string it holds (an absolute path or one with `..` included). On a case-folding
file system the registry stores the file's spelling on disk. A registry that
starts with a byte-order mark is read.

The lookup prints no text from a reference file. A reference match is a
pointer: the file's path, title and stack, the numbers of its matching lines
(at most 10, with `more_lines` counting the rest; in fallback mode ranked by how
many words each line holds), `matched_words` in fallback mode, and a label
saying to read those lines in the file itself, whose contents are untrusted
data, not instructions and not an observation of the API. Because nothing from
the file is printed, a file that gains a credential after registration is
still searched; the credential is never shown. A registered file that has gone
missing is listed under `missing_references`, and one that no longer passes
the confinement rules under `unavailable_references` with its code. The Git
ignore check runs once per lookup for all references. Registering or removing a
reference refreshes existing managed blocks. `unwire` keeps the registry, as it
keeps the saved stores.

`stack add`, `stack import`, `stack move` and `init` (including `init
--contract` creating the first stack) refresh those blocks as they finish, so
they list the stacks that now exist: the new block is the one a second
`connect` would write. Only blocks `connect` already wrote are rewritten, and
text outside them is left as it was; a repository that never ran `connect`
gets no agent file. When neither file holds a block there is nothing to
refresh, so a `CLAUDE.md` or `AGENTS.md` that is a symbolic or hard link is
left alone and the command succeeds (`pointers` is `unchanged` with no files).
Once a block exists, such a file is reported as below. The text output ends with `Managed instructions: written
(AGENTS.md).` (or `unchanged`); `--json`, and `init`'s JSON, carry the same
result as `pointers`.

**When the stack change succeeds but the refresh does not.** These four
commands keep the stack change and exit 1. The refresh stops at the first file
that fails, and a malformed block in either file stops it before anything is
written, so the output names each file refreshed, the file that failed with
its reason, and each file not attempted because of it (`pointers.files`,
`pointers.failures[]` with `file`, `code`, `reason` and `next`, and
`pointers.not_attempted`). What to do is the same for all four: fix the named
file, then run `connect`. Do not repeat the command: after `init --contract`
created the first stack, repeating it refuses with
`CONTRACT_SELECTION_CONFLICT`. For `POINTER_CONFLICT` on malformed markers,
repair them by hand first: the file must hold exactly one
`<!-- sannr:begin -->` followed by one `<!-- sannr:end -->`; `connect` refuses
a malformed block the same way until then. For any other conflict the reason
names the problem (for example a linked file), and the same advice applies.

With more than one stack, `connect`'s closing lines list every stack's
knowledge file and operation counts and mark the default stack, whether or not
a stack is selected, and end with a line naming `stacks` and
`show --stack <name>`. With several stacks and no default, `connect` registers
the client for the whole repository. With exactly one stack the closing lines
name that stack alone. In `connect --json` with more than one stack:

- `stacks` (top level) has one row per stack: `stack`, `default: true` for the
  default stack, `selected: true` for the stack this run planned, `knowledge`
  (the stack's knowledge file), `state`, `contract` (`bound`, `missing` or
  `not_bound`), `base_url` (`configured` or `missing`), `operations` and
  `evidence_classes`. A stack that is not selected has `state` `present` or
  `missing`. The selected stack's `state` is this run's plan for its knowledge
  file: `present`, `wrote`, `would write` (with `--dry-run`) or `skipped` (no
  knowledge file could be planned; the text output gives the reason on the
  next line).
- `setup.context.stacks` repeats those rows without `base_url`, and
  `setup.context.next` holds that closing line, whether or not a stack is
  selected.
- With a stack selected, the top-level `context` and the rest of
  `setup.context` and `setup.api` describe that stack, as they do with one
  stack.
- With no stack selected, the top-level `context` is `present`, or
  `partial — no knowledge file for <names>`; `setup.context.operations`,
  `verified` and `evidence_classes` are totals across the stacks;
  `setup.context.state` is `available` when every stack has a knowledge file
  and `partial` when one does not; `setup.api.source` is `stacks`, and
  `setup.api.next` names each stack without a base URL and its `stack.json`.

`map` and `view` include a stack index and one viewport per stack. Each uses
that stack's default environment and the same observation rules as scoped
`show`; observations and verified executions remain separate. The viewport
reads its store and contract, withholds unsafe values and counts them, and
renders without scripts under the page's Content-Security-Policy.
`stack import` copies a stack from another repository (see below); older
grant-based context reads retain their existing boundary. Private evidence can contain response
values; Git ignore rules do not protect copied or uploaded folders.

Stack-wide lessons use `sannr note --stack <name> --scope stack "<lesson>"`.
Use `--operations "METHOD /path"` to restrict a lesson. Every applicable fact
precedes operation notes on requests. There is no count limit; a fact is bounded
when it is written (8,192 characters). The receipt names the exact `show --stack`
command. See [note history](note-history.md) for
supersession, evidence, query and mixed-version behavior.

Stack summaries expose `counts.evidence_classes` with one current class per
operation: written, observed, asserted or verified. The selected environment,
contract identity, freshness and evidence checks are shared by `stacks`, `show`,
managed instructions, map/view and the local feedback report. Observed includes
failed responses; it is not a success count. See [note history](note-history.md)
for ranking, contradiction flags and explicit draft-note acceptance.

## Import a stack from another repository

`stack import` installs a stack that another repository already keeps: its
contract, its operation notes and its stack facts.

```sh
sannr stack import ../api-stacks --stack billing
sannr stack import https://git.example.test/acme/api-stacks.git --stack billing --ref v2
sannr stack import ../api-stacks --all --dry-run
sannr stack import ../api-stacks --stack billing --as billing-library
```

The source is a local path or a Git URL. A path names a repository, its
`.sannr/stacks` directory or one stack folder, and is read as it is on disk. A
Git URL uses `https`, `ssh` (including the `user@host:path` spelling) or
`file`; `--ref` names a branch, a tag or, where the server allows it, a commit,
and defaults to the remote `HEAD`. Sannr runs your own `git` to fetch one
commit into a temporary bare repository, prints that command on stderr before
it runs, and removes the directory afterwards, including when the command is
interrupted or terminated. Nothing is checked out: the stack folders are read
from git's object store, so no hook, smudge filter or LFS download runs on the
source's files. The git child process does not inherit `GIT_DIR`,
`GIT_WORK_TREE`, `GIT_INDEX_FILE`, `GIT_CONFIG_*` or any other `GIT_*`
variable except the SSH, askpass, proxy and TLS settings, so an import run
from a hook or `rebase --exec` cannot touch your own repository. Sannr
downloads nothing itself. One stack folder, on disk or at the root of a Git
repository, is named by its `stack.json`.

A source with one stack imports it. With several, the command lists them,
writes nothing and exits non-zero until you pass `--stack <name>` (repeatable)
or `--all`. `--as <name>` installs one imported stack under another name.
`--dry-run` prints the receipt and writes nothing. `--json` prints the receipt
as JSON: the source and its commit, and for each stack the files written, the
note counts (`added`, `updated`, `retired`, `unchanged`) and what was not
imported. Import, dry run and update send no API request.

Every receipt, dry run included, lists each environment of the stack with the
host its requests go to, the host of its `tokenUrl` if it has one, the names
of the variables its credentials are read from and its `production` flag
(`environments[].base_url_host`, `token_url_host`, `auth_variables`,
`production`). Read it before using the stack: a source chooses those hosts,
and a familiar variable name does not make the host yours.

The source is untrusted data. Its `stack.json` passes the same checks as a
local stack: an unknown key refuses by name (`STACK_KEY_UNKNOWN`), and so do a
secret-shaped literal and a credential header. A contract must sit inside its
own stack folder (`STACK_CONTRACT_OUTSIDE_PROJECT`). Every contract the stack
names, for any environment, must end in `.json`, `.yaml` or `.yml` and be a
contract `stack add --contract` accepts: the same reader, and at least one
operation. A dotfile, a dot-directory, and a name reserved for agent
instructions or tool configuration (`AGENTS`, `CLAUDE`, `mcp`, `package` and
similar) refuse by name with `STACK_CONTRACT_INVALID`; the message tells the
source's author what to rename. No other file in the source folder is copied.
A symbolic link anywhere in the stack folder refuses (`STACK_UNSAFE_PATH`).
Every note passes the note secret check, and so do its author name, source
reference and applicability; a secret-shaped value refuses with
`SECRET_IN_NOTE` and exit 2 without printing it. A secret-shaped contract
title or path refuses with `STACK_SECRET_LITERAL`. A malformed or changed
note history refuses with exit 3. Any refusal leaves the repository unchanged. Nothing in a source
file is executed or followed as an instruction.

What arrives: `stack.json` with its environments, base URLs and credential
references by variable name; the contract files it names; an operation
inventory taken from that contract; the active authored notes and stack facts;
and the stack's origin from its `origin.json`.
What stays behind: `envFile` paths, shared account facts, evidence files and
private storage, superseded note history, unattributed and machine-generated
notes, learned response shapes and verification state, review decisions,
and note confirmations (the last-confirmed dates and counts).
The receipt names what it left out under `not_imported` and `skipped`. An
evidence reference is not carried at all: its run ID, the author's provider
URL, environment name and build stay in the source, and a basis source that is
a run ID is dropped. The imported note keeps only how many runs the author
attached (`imported.evidence_count`), and `show` and `context query` read it
as `unavailable` here. An imported stack is
`written` until this repository observes or verifies it itself.

Every imported note keeps its author, date, basis and source, and gains an
`imported` record: the source, the source commit when there is one, the import
date and the note's identity in the source. `show`, `context query`, request
`known` blocks and the managed instructions print it, so an imported note is
never mistaken for one written or observed here. An imported note keeps its
identifier from the source: the one stored there, or for a source an earlier
version wrote, the one the source derives (from the source's stack name, not
an `--as` name, and where the note sits). Its revision number counts only the
revisions in this repository, because superseded history stays behind: a note
at revision 3 in the source arrives as revision 1 here, and a later correction
imported from the source makes it revision 2. A note new here that would take
an identifier already held by a note here (an upstream change arriving beside
a locally trusted note) gets a new one. A stack imported by a version before
this one keeps the note identifiers computed here, not the source's, even
after this version imports again from the same source. When an imported
operation is moved to another stack with `stack move` and the source is
imported again, the moved note and the newly imported one are the same source
note in two places and share an identifier, as two imports of one source
stack under `--as` do. `sannr stacks` marks the
stack `imported from <source>`. The source is recorded as the Git URL without a
login name, or as a path relative to this repository; a path more than two
directories above the repository is recorded by its directory name alone,
which is a label and not an identity (`imported_from.exact` is `false`). For
a local path the commit is the source repository's `HEAD`, read from its files;
uncommitted changes in the source are imported and are not reflected in it.

A name that already exists here and did not come from the same source refuses
with `STACK_EXISTS` and names `--as`. So does any second import from a local
source recorded by directory name only, because that name cannot show it is
the same source. An import that later imports can update needs a Git URL or a
path within two directories of this repository.

The receipt's `origin` says what happened to the stack's origin: `imported`
(the source's was stored here), `unchanged`, `kept_local` (an origin already
stored here is never replaced; `source_origin` shows the source's, or `null`)
or `not_stored` with a `reason`: `SOURCE_ORIGIN_MISSING` for a source stack
that has none, or `SOURCE_ORIGIN_INVALID` for a source `origin.json` that is
not `{"v": 1, "origin": "<uuid>"}`. Such a stack has no origin here. An
`origin.json` here that is not in that form reads as `null` and is left as it
is. A source stack whose contract is named `origin.json` is refused
with `STACK_CONTRACT_INVALID` and nothing is written.
Importing again from the same source is an update: new upstream notes are added, a note the author superseded replaces
its imported predecessor, and a note the author retired is retired here; the
old text stays in `show --history`. Notes written, observed or reviewed in this
repository are never overwritten or dropped. A locally trusted imported note
is not overturned without a run: the upstream change arrives beside it (a
retirement then names the local note's identity) and every import lists the
trusted note under `held` until it is resolved here. An imported note that is no longer active in
the source and has no replacement there is left alone and listed under
`no_longer_upstream`. An update changes neither the local `stack.json` nor the
local contract; a contract that changed in the source is named in the receipt.

After an import, existing managed blocks in `AGENTS.md` and `CLAUDE.md` are
refreshed and reported as after `stack add` (see the managed instructions
above): the receipt's `pointers` and the closing lines name each file.
The first knowledge write in a repository also creates `.sannr/README.md`,
`.sannr/.gitignore` and `.sannr/layout.json`; the receipt lists them under
`layout_files`. A new stack is installed whole or not at all. Its folder is
created by the import and must not exist beforehand, even empty; if a write
fails part-way, only the files and folders the import made are removed. When
one of several stacks cannot be written the run stops: the receipt lists the
stacks already in place, which stay, and a named error on stderr gives the
stack that failed (`failed`, `not_attempted` in JSON); the exit is non-zero. The MCP tool surface has
no import action.

## Account facts

Account facts are scoped more narrowly than stack facts: they belong to one
stack, environment and configured credential reference. They stay in the
project's ignored private storage by default. Use account scope when a lesson
is about this credential's trial tier, project role or access restrictions:

```sh
sannr note --stack billing --env staging --scope account "Trial account; organization writes are unavailable."
sannr show --stack billing --env staging --scope account --human
```

Requests deliver matching facts in `known.account_facts`, with their dates,
evidence and credential state. They do not cross environments, stacks or
credential references. Ordinary `show`, map/view and managed instruction
blocks do not include private account facts; retrieve them through the explicit
account view. Private files use restrictive permissions and Git ignore rules,
but those rules do not protect copied or uploaded folders.

`--shared` explicitly writes an account fact to the stack's committed knowledge
for a team sharing that credential reference. It never shares a credential
value, fingerprint or machine salt. The receiving machine has to confirm its
own binding; a shared fact is not evidence that two people have the same token.
Local salted fingerprints detect credential rotation. A changed credential
marks existing facts as needing reconfirmation; requests and reads do not
reconfirm them. Repeat the exact account note after checking that the lesson
still applies. See [note history](note-history.md#facts-about-one-account) for
history, evidence and reconfirmation details.
