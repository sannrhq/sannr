# Known limitations

What Sannr does not do in this release, in one place, so you can tell a gap
from a bug. Bugs go to [GitHub Issues](https://github.com/sannrhq/sannr/issues);
see [SUPPORT.md](../SUPPORT.md).

## Platforms and hosts

- macOS, Linux and native Windows with Node 22 or newer. See
  [Windows](install.md#windows) for installation, what CI verifies there and
  NTFS permission limits: Windows file privacy relies on directory ACLs, which
  Node's POSIX mode bits do not describe. WSL is not required and has not been
  part of the testing. In PowerShell (the shell Codex uses),
  `./node_modules/.bin/sannr` can hit the `.ps1` launcher, which the default
  Windows client execution policy blocks; run
  `node .\node_modules\@sannr\sannr\bin\cli.mjs` or
  `.\node_modules\.bin\sannr.cmd` instead. Git Bash, which Claude Code uses,
  runs the `./node_modules/.bin/sannr` form as written. The optional
  `--claude-hook` checks only Claude Code's Bash tool, so on Windows it does
  not cover commands run through Claude Code's PowerShell tool.
- Not yet qualified on Windows. The full product suite, run on Windows through
  the manual `windows_full` CI dispatch, still reports failures outside the
  flows the Windows lanes verify on every change. Most are test-harness
  assumptions, but these product behaviors are known not to work there yet:
  `migrate` refuses an existing evidence directory because it checks for
  POSIX mode 0600, which NTFS does not report; relative paths from source
  scanning and some `connect` and `map` output use backslashes where the
  committed knowledge format expects forward slashes; and a migrated
  pre-layout registration can write an unescaped backslash into JSON. Treat
  stack migration and source-derived paths on Windows as unsupported until a
  release notes otherwise.
- Claude Code, Codex and Cursor are the hosts `connect` registers. Cursor is
  detected only when a `.cursor/` directory already exists. Other MCP hosts can
  point at `sannr mcp serve` by hand, but setup does not write their files.
- Claude Code needs a restart to load a new MCP registration. Until then the
  `api_request` tool is absent and the installed skills fall back to the CLI.
- `workbench open` opens the Workbench without a terminal, from an agent's
  shell or a script. The terminal launch, `workbench` with no subcommand, still
  needs an interactive terminal for its pairing code. Neither supports a
  tunneled or remote browser.

## Setup without a contract

- `connect` with no OpenAPI document in the repository creates no stack, and
  `note` refuses with `CONTEXT_UNAVAILABLE` until `stack add` or
  `start --contract` creates one. Before that first stack, the `doctor` config
  row still names `.sannr/config/api-environments.json`, which is the older
  single-store layout; you do not need that file. The generated `.sannr/README.md`
  lists the older paths until the first stack exists, then the stack paths.
- A stack without a contract can make requests and keeps private evidence, but
  shared capture is skipped (`CONTRACT_NOT_BOUND`): no response structure is
  promoted into the knowledge file, and the Workbench lists the operation as
  not recorded. Authored notes still work and are delivered to agents.
- Monorepos get one install at the root. Stacks separate APIs inside it, but
  nothing scopes a stack to a package folder yet.
- A stack is shared across repositories by copying it with
  [`stack import`](stacks.md#import-a-stack-from-another-repository); there is
  no live link. It brings the contract, the active authored notes and the
  stack facts. Evidence references (only their count), learned response shapes, verification state, review decisions,
  superseded history and unattributed notes are not imported. An update never
  changes the local `stack.json` or contract, so a contract that changed in
  the source is reported and has to be replaced by hand. A Git source is
  fetched over `https`, `ssh` or `file` only; `--ref` with a commit ID works
  only where the server serves that commit. A local source more
  than two directories above the repository is recorded by directory name
  alone and can be imported once per name; a later import from it refuses
  and names `--as` rather than update. Contract files must end in `.json`,
  `.yaml` or `.yml`. Import provenance on a
  note imported a second time through an intermediate repository names the
  intermediate repository only. Clients older than this command read an
  imported stack but do not mark it. The older grant-based context reads
  across repositories remain an opt-in capability with their own
  [guide](dependency-graph.md).

## Protocols

- HTTP, GraphQL, JSON-RPC, gRPC and WebSocket, within each adapter's
  documented bounds in [protocols](protocols.md). The adapters are optional,
  pinned packages; a missing one is named with its install command.
- Not supported: generic server-sent events, incremental or multipart GraphQL
  HTTP results, GraphQL over GET, persisted queries, GraphQL multipart file
  uploads, GraphQL subscriptions over legacy subprotocols, JSON-RPC wire
  batches and notifications, an OpenRPC loader, gRPC reflection, and mutual
  TLS. Apollo GraphQL and Federation are planned.
- GraphQL schema files are supplied by you (SDL or introspection JSON in the
  project); Sannr does not fetch or write one, and does not validate returned
  fields against it. Protocol observations are kept under `api_context` and
  read with `context query --stack`; `show` and the Workbench list the notes
  on a GraphQL operation, not those observations.
- Protocol adapters do not retry or follow redirects. HTTP redirects follow the
  client's credential, body and method guards, and some are refused.

## Imports

- Inputs: Postman v2.1 JSON and v3 YAML, Insomnia v4 and v5 exports, Bruno
  files or directories, curl commands and OpenAPI documents.
- Collection scripts are never executed. Only recognized assertions translate;
  everything else is quarantined by name in the loss report, and requests
  without a usable assertion stay in the todo file. A successful import is not
  evidence that the API passed anything. Details in [imports](imports.md).
- A Postman request with no test can be sent only when the import named an
  environment (`--environment-file` or `--environment-name`) and the request
  is complete: it is then also a saved request. Form data, urlencoded and raw
  bodies that are not JSON, Basic authentication, credential headers, a
  request to a second host and a request
  under a second credential are not written; each stays in the todo file with
  a code. Sending a saved request runs no assertion. See
  [requests without a test](imports.md#requests-without-a-test).
- A Postman path variable (`/orders/:orderId`) is imported as its value, not
  as a path variable: the value under the URL's `variable` list takes the
  segment's place, a value that is one `{{variable}}` makes the segment that
  variable, and with no value the request waits for one (it is not a step; with
  an environment named it is a saved request with a path input of that name).
  A value that would have to be encoded to stand in a path is not guessed at:
  the request stays in the todo file. No request is sent with `:orderId` in
  its path. Export writes the value or the variable, never the `:name` form.
- `import capture` sends one imported request on the operator's word and
  proposes a check from the response. The check says only the status and
  which fields were present and of what type, to three levels and 25
  clauses; it holds no value, no header and nothing about array items. It is
  labelled `observed`: it says the API still answers as it did on the day it
  was looked at, not that the answer is right. Only a 2xx response proposes
  anything. A request that holds a variable nothing defines, one the import
  did not save and one whose todo entry was changed by hand are never sent
  by it. On a stack with no contract the observation is not written to the
  shared knowledge file. Export keeps the label and drops the day and the
  run. See [capture](imports.md#capture-a-check-from-what-the-api-answered).
- A saved request names one environment, so an imported one is bound to the
  one the import chose. An environment holds one credential reference: a
  request with another reference, or marked "No Auth" beside one, is not
  written. A request with no auth block anywhere is sent under the
  environment's reference, as a suite step is, where Postman sends it with
  no credential; the import report names each such request.
- The saved-request listing reads at most 500 files. An import writes saved
  requests in the collection's order until the listing is full and names the
  rest (`IMPORT_REQUEST_LISTING_LIMIT`). Each new one is saved through the
  product's own save path, which lists the others first: 500 new requests
  took about 17 seconds on the development machine.
- A values file holds the literals the collection wrote, in a private file
  Git ignores. The same literals are in the todo file and in suite steps,
  which are committed, as they were before saved requests existed. With a
  bound contract, imported query, header and path inputs are strings, so an
  operation whose parameter is declared as a number is refused
  (`SAVED_BINDING_TYPE`).
- Postman test statements translate only in the forms listed under
  [Postman assertion coverage](imports.md#postman-assertion-coverage). Checks
  inside a loop or a condition, inclusive comparisons (`at.least`, `at.most`,
  `within`), emptiness with no known type, response time, raw body text and
  schema validators have no exact suite clause and are reported, not converted.
- A Postman variable set from a response chains to later requests only under
  the rules in [chained requests](imports.md#chained-requests): one direct
  response field, no other writer, a runnable storing request. Computed
  values, variables set in pre-request scripts and anything credential-shaped,
  a login token included, are never chained.
- `import conversions` lists what an import quarantined and where each script
  sits in the source; it converts nothing itself, and it reads Postman
  collections only.
- `import --environment-file` reads Postman environment and globals exports
  only; Insomnia and Bruno environments are not read by it. It copies one
  value into a committed file, the base URL. A variable Postman types
  `default` is a name on the environment's `localVariables` and a line in a
  private file that a person fills in, or that `--copy-plain-values` fills
  when the value neither reads nor looks like a credential. Every other
  variable is only named in a comment. Postman Vault references are named,
  not resolved.
- `import --environment-file` reads only the type `default` as plain. An
  export that gives its variables no type, or an older one that types them
  `text`, lists nothing, so no request can read those variables from the
  private file until a person lists them by hand. A variable Postman types
  secret is taken off `localVariables` at every import, including one a
  person listed on purpose.
- An import writes environments only when it produces a runnable suite or at
  least one saved request. A collection whose requests all lack a usable
  assertion and of which none can be saved ends as `SUITE_EMPTY` and gets no
  environment; so does any such collection imported with no environment
  named.
- `--environment-name` creates an environment only when the collection spells
  out a host: the host most requests name becomes its base URL. It supplies
  no variable, so a collection whose requests open with an undefined
  `{{baseUrl}}` needs an environment file.
- An import with environments attaches a request to an environment's base
  URL only where the collection ties it there: its URL names the host that
  became the base URL, or opens with the base URL variable. A request with
  no host of its own (a path only, a bare word, an empty URL, or a variable
  nothing gives a value) stays in the todo file with
  `IMPORT_REQUEST_HOST_UNKNOWN`, with a test or without, until its URL has
  a host or opens with a variable an environment file defines. A URL with a
  host and no scheme (`api.example.test/v1/orders`) is read as a path, not
  as that host.
- An import with environments that takes no base URL (no URL names a host,
  and no file defines a variable the URLs open with) ties a request to the
  stack's base URL only when its URL opens with the one variable the
  collection's URLs open with (`{{baseUrl}}`, or a name the collection or a
  supplied file declares). A collection of paths only, or one whose URLs
  open with two such variables, then has no runnable request, and the import is
  refused with `SUITE_EMPTY`; the same collection imports with no
  environment flag, where every path is relative to the configured base URL.
- An import that names an environment the stack does not have, and cannot
  create it for want of a base URL, still writes its suite for that stack:
  the steps run against the stack's default environment, and saved requests
  are written for it.
- A stack environment has one base URL. With `--environment-file`, a request
  that takes its host from a second variable, or spells out a host, goes to
  the todo file instead of being sent to the base URL.
- Whether an environment is production is read from its host and name and
  errs toward protection: an environment with no non-production sign is
  written as production until `--not-production` says otherwise. The reading
  is a heuristic and is not a statement about the deployment.
- A credential reference is named after the variable an auth block holds
  only when the field is exactly that variable; the name is rewritten to an
  upper-case environment-variable name. Basic authentication and OAuth 2 auth
  blocks are not converted.
- `import readiness` reads files on this machine. `set` means a name has a
  value a request can take, not that the API accepts it. It covers suite
  steps and the saved requests the import wrote, not the other requests of
  the todo file.
- A `{name}` placeholder reads an environment's local file only for names
  the environment lists under `localVariables` in `stack.json`; see
  [stacks](stacks.md#the-local-file). A listed name is still not read when a
  credential reference uses it, when it reads like a credential or when its
  value is credential-shaped. Those checks are words and shapes and do not
  recognize every credential, so what is listed is what protects a line. A
  name with a space or other character outside letters, digits, `_`, `.` and
  `-` cannot be listed or supplied from that file.
- A value a placeholder takes from the local file is sent to the
  environment's host and kept, as part of the request, in private evidence
  and in the usage log on the machine. When the request matches a contract
  route, the committed knowledge file records a SHA-256 of that evidence
  file, as it does for every request.
- A stack that uses `localVariables` is refused with `STACK_KEY_UNKNOWN` by
  a release that does not know the key.
- Bruno pre-request and post-response scripts, settings and unsupported
  assertion forms are reported, not converted.
- Export writes Postman Collection v2.1 only, from one suite or one stack's
  saved requests at a time, and HTTP requests only. Non-HTTP steps, multipart and file bodies and `finally`
  cleanup steps are left out; assertions the importer could not read back,
  polling and pagination are reported, not written. A suite export also
  writes the complete requests an import left in its todo file, with no test;
  the others in that file are named, not written. An import of the exported
  file with the same environment files leaves the stack's environments as they
  were; Basic auth, a form body, a non-JSON string body, a capture no later
  request uses, and a typed emptiness or length check on an array or object do
  not come back as they were. Credential variables are exported under their
  reference names (`{{ORDERS_KEY}}`), which may not be the names a Postman
  environment defines. A suite export gives a host back only as the value of
  the base URL variable, and only when the imported collection itself held
  it and the stack environment still does: not a host from an environment
  file or a globals file, not for a project last imported before imports
  recorded these things, not for saved requests, and not in the first
  collection's own spelling. A request the collection gave no host is left
  out of an export that writes the host, and named. The product tests check the written structure and what
  an imported suite sends to a loopback server, not how the file behaves
  inside the Postman app. See [export to Postman](imports.md#export-to-postman).

## Discovery and maps

- `map`, `survey` and `audit` find the source patterns they know. They can
  miss APIs and dependencies, a found endpoint is not necessarily live, and an
  empty inventory means nothing recognized was found, not that setup failed.
  Scanner limits are in [discovery](discovery.md).
- `doctor`'s default probe depends on GitHub's anonymous API, which allows 60
  requests per hour per IP address. On a shared network it can return 403; see
  [troubleshooting](troubleshooting.md).

## What the records can and cannot say

- A contract declaration, a recorded observation, an authored note and a
  passing assertion are kept apart on purpose. A note is what someone wrote;
  it is not verified by being stored. An observation is what one execution saw
  in one environment at one time.
- Freshness and provenance help an agent decide whether to reuse or re-check a
  fact. They do not make it true elsewhere or later.
- The `receipt` and feedback counts come from the local usage log: envelope
  sizes compared with raw response sizes, notes delivered, drift surfaced. They
  are not a measurement of session cost, time or accuracy, and Sannr makes no
  claim about how it compares with any other tool or convention.

## Workbench

- Local only: IPv4 loopback, ephemeral port. A terminal launch pairs with a
  code typed at the terminal; its authority expires after 15 idle minutes or 8
  hours, and closing the terminal closes it. `workbench open` runs one
  background process per checkout that stops 30 minutes after its last page
  request or after 8 hours; a tab it left open then shows a not-connected
  screen and does not reconnect by itself.
- Each `workbench open` hands the browser a new address to open, which
  browsers show in a new tab. It cannot bring an existing tab forward, and it
  opens the browser only on the machine that runs the command.
- No secret store. Credentials come from the stack's environment source; the
  page shows reference names and readiness, never values.
- The Request view sends HTTP requests with JSON or form bodies, one at a
  time, without assertions. It treats an empty field as missing, so it cannot
  send an empty string as a value. Activity lists only requests made through
  Sannr on this machine.
- The Request view lists a stack's first 500 operations. The rest open only
  through **Another endpoint**, by method and path; there is no filter yet.
  The Request view offers at most 32 stacks, and it does not say when a
  repository has more. The Workbench view and the Map keep read bounds of
  their own, which this list does not change.
- Native installers, import editing, suite and batch launch controls, surveys
  and in-flight recording are not in this release.

## Feedback

- `feedback --send` is the only path that contacts a Sannr service, and only
  after a human yes. The payload is capped at 32 KiB and 4,000 characters per
  answer, is anonymized, and cannot be redirected to another endpoint.
