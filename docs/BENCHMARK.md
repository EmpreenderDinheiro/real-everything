# Benchmark: Real-Everything and three MIT projects

This compares the toolkit with three open-source projects, for one job: **writing a specification of an Electron or
Windows application from its shipped files, and checking our own application against it**. It is not a general ranking.

## 1. Scope and method

### Commits read

| Project | Commit read | Commit date | Licence |
| --- | --- | --- | --- |
| [morluto/rea](https://github.com/morluto/rea) (version 7.1.0) | `79486b118a0b8b2bee5636eb1090d9d884fb3154` | 2026-12-23 | MIT |
| [giveen/decomp.anything](https://github.com/giveen/decomp.anything) | `a37f31b9d77cfa800963e4fcdb66f4201a2adc37` | 2026-11-14 | MIT |
| [protonspy/harness-for-rea](https://github.com/protonspy/harness-for-rea) (release 0.6.0) | `37da136a23f82f4d6d846bbaca7094f963dca837` | 2026-12-09 | MIT |

Paths given for a project are paths in its repository at that commit.

Our side, on 2026-12-23. The work is spread over branches that were not yet merged into `main`:

| Part | Branch | State |
| --- | --- | --- |
| asar, JavaScript resolution, CLI, MCP | `core/foundation` | pull request open |
| Feature ledger, native back ends | `feat/ledger`, `feat/native-backends` | pushed |
| PE, fuses, runtime | `feat/native` | pull request open |
| IPC map, desktop surface | `feat/electron-maps` | local, not pushed |
| JavaScript inventory, design tokens, SQLite | `feat/inventories` | pull request open |
| Application snapshot and version diff | `feat/snapshot` | pushed, unfinished (not registered as commands) |

### Method

- The reference projects were read as untrusted data. Nothing in them was installed, built or run.
- A statement about a reference rests on its documentation or source. Documentation was taken at its word; the code
  behind it was mostly not audited, and no result was reproduced.
- **not found** means not found in the parts read. It does not mean the project lacks it.
- Ours was read from source on the branches above. The tables do not claim that our operations were tested on real
  applications.

### What was not checked

- rea has about 11,000 files. Read: `README.md`, `SECURITY.md`, `DISCLAIMER.md`, `THIRD_PARTY_NOTICES.md` (start),
  `docs/reference/` (supported targets, MCP contracts, limits, obligation ledgers), the Electron, JavaScript, SQLite,
  fuse, PE and desktop guides (partly), parts of `src/application/javascript`, `src/domain` and `src/artifacts`, and
  keyword searches over `src` and `docs`. Its tests and most providers were not read.
- decomp.anything: `README.md`, the file list, the start of `rea.py` and `app/features.py`, keyword searches.
- harness-for-rea: `README.md`, the analysis-contract and vector-replay requirements, the unknowns ledger, event-log
  redaction, the specialist Dockerfile, the file list.
- Speed, output size, accuracy and ease of installation were not measured for any of the four.

## 2. Capabilities

**yes** covers the need, **partial** covers part of it, **via rea** means the project relies on rea for it.
Letters after a cell of ours give the branch: (c) core, (l) ledger/back ends, (n) `feat/native`,
(e) `feat/electron-maps`, (i) `feat/inventories`, (s) `feat/snapshot`.

| Capability | Real-Everything | rea | decomp.anything | harness-for-rea |
| --- | --- | --- | --- | --- |
| asar | yes (c) | yes | via rea | via rea |
| JS bundle analysis | yes (c, i) | yes | via rea | via rea |
| Source-map recovery | no | yes | via rea | via rea |
| Client routes | yes (i) | yes | via rea | via rea |
| IPC and preload bridge | yes (e) | yes | via rea | via rea |
| Windows and their options | yes (e) | yes | via rea | via rea |
| Keyboard shortcuts, menus, tray | yes (e) | not found | not found | not found |
| Custom protocols | yes (e) | yes | via rea | via rea |
| Electron fuses | yes (n) | yes | via rea | via rea |
| PE structure | yes (n) | yes | partial | via rea |
| Design tokens from CSS | yes (i) | not found | not found | not found |
| SQLite | schema only (i) | schema and rows | via rea | via rea |
| Product feature ledger and parity | yes (l) | partial | partial | partial |
| Version diff of an app | partial (s) | yes | native functions | not found |
| Native decompilation | external back end (l) | yes, external engines | yes, external engines | via rea, IDA |
| Dynamic analysis | no | yes | partial (imports traces) | yes |
| Mobile and firmware | no | yes | yes | via rea |
| Agent isolation | partial (c) | no | partial | yes (Docker) |
| MCP server | yes (c) | yes | yes | internal only |
| CLI | yes (c) | yes | yes | terminal UI |
| Evidence model | yes | yes | byte match for code | report contract |
| Licence | MIT | MIT | MIT | MIT |

## 3. The reference projects

### 3.1 rea

**What it is.** A CLI and MCP server, in TypeScript on Node, for reverse engineering many kinds of target: native
binaries (through Hopper, Ghidra, IDA or Kuna), JavaScript and Electron applications, websites, .NET, Android,
firmware and recorded runtime or network activity (`docs/reference/supported-targets.md`).

**Strengths for our use.**

- An application graph connects asar entries, main, preload, renderer and utility code, `BrowserWindow`,
  `contextBridge`, IPC channels, endpoints, storage and native add-ons, with coverage stated as complete, partial,
  unknown or unavailable (`docs/guides/javascript/javascript-application-graph.md`).
- It follows source maps to original module names and compares two versions of an application graph
  (`docs/guides/javascript/javascript-application-workflows.md`).
- A route inventory says where each route pattern came from and what is unknown
  (`docs/javascript-route-inventory.md`).
- Evidence records have identities, an artifact digest, a provider, an authority and a confidence of `observed`,
  `derived` or `inferred` (`src/domain/evidence.ts:233`, `docs/reference/mcp-contracts.md`). Results too large for an
  agent are kept and paged.
- Fuse reading covers Mach-O, PE and ELF and is careful about unknown wire versions (`docs/electron-fuses.md`).
- PE support goes further than ours in places: Authenticode signer and certificate fields, TLS callbacks and
  load configuration (`docs/pe-certificates.md`, `docs/pe-imports.md`, `docs/pe-load-config.md`). It also reads
  `.lnk` files (`docs/guides/native/windows-shortcut.md`).
- Obligation ledgers and reconstruction coverage require a passing verifier, bound to the implementation's digest and
  the obligation's revision, before a claim about a rebuild closes
  (`docs/reference/reconstruction-obligation-ledgers.md`, `docs/reconstruction-coverage.md`).

**Gaps for our use.**

- No extraction of design tokens was found, and no listing of global shortcuts, menus or tray.
- Its ledgers are about technical obligations (parsers, fixtures, verifiers, owners), not about what a product does
  for its user. We found no product-feature parity report and no check that prose does not copy the analysed program.
- It states that it is not a sandbox; it runs with the user's permissions (`SECURITY.md:11`).
- The surface is large: many tools, optional engines and settings. For a narrow job, that is more to learn and to
  send to a model.
- ASAR block integrity declarations are not validated (`src/artifacts/AsarListing.ts:23`). Ours does not validate
  block integrity either; it checks each file's recorded SHA-256 on extraction
  ([`src/asar/operations.ts`](../src/asar/operations.ts)).

**Ideas we adopt.** Evidence and stated limitations on every result; an outline plus paging for large results;
refusing to turn a static observation into a claim about runtime behaviour.

**What we do differently.** A small set of operations aimed at one job; a ledger written in product terms, in the
analyst's own words, that another application can be measured against; CLI and MCP generated from one operation
registry ([`src/registry.ts`](../src/registry.ts)); read and write roots for the MCP server
([`src/core/policy.ts`](../src/core/policy.ts), [`src/mcp/start.ts`](../src/mcp/start.ts)).

### 3.2 decomp.anything

**What it is.** A fork of decomp.wtf: a Python application with a web interface and an MCP server for *matching
decompilation* (agents write C or C++ until the original compiler reproduces the same bytes), for games and PC
programs. Other targets, Electron included, open as projects analysed by rea (`README.md`; `src/decompnet/rea.py`
pins `rea-agents@6.7.0`). It runs on Linux, and on Windows through WSL 2.

**Strengths for our use.**

- Verification with no ambiguity for native code: a function matches byte for byte or it does not (`README.md`,
  "How matching works").
- Code that is only reconstructed is stored and labelled apart from verified matches (`README.md:201-208`).
- Work is split into items that agents claim, with findings collected on one dashboard. In a JavaScript project, a
  literal seed (route, string, IPC channel) is traced and each reached node becomes a work item
  (`README.md`, "Feature traces").
- Two versions of a binary are compared function by function on normalized instructions (`README.md:382-385`).
- Agents get only its tools, with no shell (`README.md:444`); rea tools that run programs or write files need the
  user's confirmation in the console (`README.md:319-323`).

**Gaps for our use.** Its goal is recovering code, not describing a product. It has no analysis of Electron files of
its own, and we found no design tokens, desktop surface or product-feature parity. Installing and using it is heavier
than a CLI.

**Ideas we adopt.** Keep what is verified visibly apart from what an agent concluded (our `confidence` field).

**What we do differently.** We do not produce or export reconstructed source. The ledger check rejects prose that
repeats eight or more consecutive words of the analysed files ([`src/ledger/check.ts`](../src/ledger/check.ts)).

### 3.3 harness-for-rea

**What it is.** A desktop application and terminal UI. An orchestrator agent plans and writes code; a specialist agent
analyses the target inside a Docker container with rea installed (`README.md`;
`sandbox/specialist-base/Dockerfile`, `rea-agents` 6.8.0).

**Strengths for our use.**

- Isolation: the specialist sees copies of the listed files in a container; changes to the user's files come back as
  patches to approve (`README.md`, "Isolation"). Its README also warns that the container has a root shell and
  internet access next to the Claude sign-in token, so a hostile target could steal it (`README.md:167-170`).
- Every analysis ends with a JSON contract that the application validates and sends back when it fails: functions,
  constants with a source or marked estimated, open questions (`specs/analysis-contract/requirements.md`).
- Open questions are kept per project, handed to the next analysis and closed with a resolution
  (`src/main/unknowns.ts`).
- Behaviour observed by running the original is recorded as test vectors and replayed against the new code
  (`specs/vector-replay/requirements.md`).

**Gaps for our use.** It is an agent runner, not an analyzer: the Electron reading is rea's. It needs Docker and model
providers, and what the agents read goes to those providers. We found no version diff or product ledger.

**Ideas we adopt.** A machine-checked format for what an analysis concludes (our ledger schema) and a list of open
questions (`unknowns`, [`src/ledger/schema.ts`](../src/ledger/schema.ts)).

**What we do differently.** We are only the tool layer and bring no agent, model or provider. Our operations read
files and do not run the target, so they need no container; that protection does not extend to whatever the calling
agent does with the answers.

## 4. What we lose by not using them

This is the honest part: in most areas they, rea above all, offer more than we do.

- **Breadth.** Android, Apple, .NET, WebAssembly, firmware, game formats, packet captures and much else. We read
  Electron applications and PE files.
- **Native code.** rea drives real decompilers with function dossiers, call graphs and cross-references. We have only
  an adapter to an external MCP server, tested against a test server in this repository and against no decompiler
  ([`docs/BACKENDS.md`](BACKENDS.md)). The adapter opens a new connection and makes one tool call per question, so a
  server that first needs a target opened in the session, as rea's native tools do, would need a wrapper. Do not
  assume rea can be plugged in as it is.
- **Runtime evidence.** What a program does when it runs: rea's browser, Electron, Frida and debugger tools,
  harness-for-rea's replayed vectors. Our results say what the code contains, not what happens.
- **Recovered names.** Without source maps we work from minified code even when an application ships a map.
- **Comparisons.** rea compares graphs, functions, export shapes and captures; decomp.anything compares native
  functions. Our application diff is not finished.
- **Proof of a rebuild.** Our parity report counts what a ledger claims with an evidence pointer. It runs nothing
  ([`src/ledger/parity.ts`](../src/ledger/parity.ts)). rea's obligation ledgers and byte matching are far stronger.
- **Maturity.** rea is at version 7, with releases, provider integrations and a large test tree. We are at 0.1.0 with
  unmerged branches.
- **Isolation.** harness-for-rea contains an agent that does run things. We have nothing of that kind.

None of this is out of reach for a user: the three projects are MIT and can be run beside ours. Choose rea when the
question is about a binary, a runtime behaviour or a platform we do not read.

## 5. What we adopt and what we improve

"Done" means code exists on the named branch, not that it is merged.

| Idea or improvement | Seen in | Status in our code |
| --- | --- | --- |
| Evidence pointer and confidence on claims | rea | done: [`src/core/types.ts`](../src/core/types.ts) |
| Every result states what it could not see | rea | done: `limitations`, [`src/core/run.ts`](../src/core/run.ts) |
| Outline and paging for large results | rea | done: [`src/core/view.ts`](../src/core/view.ts) |
| One definition serving CLI and MCP | rea (shared workflows) | done: [`src/registry.ts`](../src/registry.ts) |
| Treat target text as data; never execute it | rea, decomp.anything | done: server instructions, [`src/mcp/server.ts`](../src/mcp/server.ts) |
| Read and write roots for agents | own improvement | done: [`src/core/policy.ts`](../src/core/policy.ts) |
| Secret redaction on all output | harness-for-rea redacts its event log | done: [`src/core/redact.ts`](../src/core/redact.ts) |
| Follow IPC wrappers across minified chunks, list one-ended channels | own improvement | done (e): `src/electron/ipc.ts`, `flow.ts` |
| Global shortcuts, menus, tray, weakened preferences | own improvement | done (e): `src/electron/surface.ts` |
| Design tokens measured from CSS | own improvement | done (i): `src/design/tokens.ts` |
| Product feature ledger, copy check, parity, diff | own improvement | done: [`src/ledger`](../src/ledger) |
| Open questions in the ledger | harness-for-rea | partial: [`src/ledger/schema.ts`](../src/ledger/schema.ts) lists them; nothing tracks who closed one |
| Version diff of two applications | rea | in progress (s): `src/app/snapshot.ts` |
| Native decompilation through external tools | rea, harness-for-rea | partial: [`src/native/backend.ts`](../src/native/backend.ts) |
| Names and module paths from source maps | rea | planned. Names and structure only; no source is to be written out |
| Trace one feature from a literal seed | rea, decomp.anything | planned |
| Check ledger evidence against artifact digests | rea | planned. The format has `subject.artifacts[].sha256`; the check does not compare it |
| Parity that requires a passing test | rea, harness-for-rea | planned. The test would be run by the user's own tooling |
| Authenticode signer details | rea | planned. Today only presence and size ([`src/pe`](https://github.com/EmpreenderDinheiro/real-everything/tree/feat/native/src/pe)) |
| Own decompiler | | rejected: mature ones exist and can be called |
| Matching decompilation, source reconstruction | decomp.anything | rejected: our output describes behaviour and does not reproduce code |
| Dynamic analysis, instrumentation | rea, harness-for-rea | rejected for this scope: it runs the target and needs isolation we do not have |
| Android, firmware, game formats | rea, decomp.anything | rejected: outside Electron and Windows applications |
| Own agent, orchestrator or web interface | harness-for-rea, decomp.anything | rejected: the calling agent is the user's choice |

"Planned" records an intention from this comparison. No date or commitment is attached to it.

## 6. Reused code

No source file in this repository was found to be copied from the three projects, and none is known to be.

The check: every `.ts` file under `src` and `test` on the branches of section 1 and `fix/redaction-precision`, as
they stood on 2026-12-23, was compared with the TypeScript, JavaScript, Python and Java files of the three clones,
looking for four or more consecutive identical lines after normalizing whitespace. It matched in two places:

- The nine Electron fuse names, in order, in `src/electron/fuses.ts` and in rea's
  `src/domain/electron/electronFuses.ts`. They are the public names and positions of the `@electron/fuses` v1 schema,
  which our file cites as its source.
- A run of `case` labels naming standard syntax-tree node types, in `src/js/inventory.ts` and in one of rea's scripts.

This check finds literal copies only. It cannot show that no code was paraphrased.

Licences of the packages we depend on, and the rule for reusing code later, are in
[`THIRD_PARTY_NOTICES.md`](../THIRD_PARTY_NOTICES.md).
