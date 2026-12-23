# Real-Everything

Real-Everything reads a desktop application and reports what it is made of and what it does: archives, JavaScript
bundles, IPC channels, windows, menus, native binaries, design tokens and database structure. It is made for AI agents
and for the people working with them. A command line tool (`rev`) and an MCP server offer the same operations.

It reads files. It never runs, changes or contacts the application it analyses.

The main use is specification: study an application, write down its features with evidence in a
[feature ledger](docs/LEDGER.md), and measure how far another application covers them.

## Install

Needs Node.js 24 or newer. The package is not on npm.

```sh
git clone https://github.com/EmpreenderDinheiro/real-everything
cd real-everything
npm ci
npm run build
node dist/cli/main.js --help
```

`npm link` makes the commands `rev` and `rev-mcp` available everywhere; the examples below use `rev`.

## Commands

A target is an `.asar` archive, an installed Electron application or a folder of extracted files. The `asar` commands do
not take a folder of extracted files, and `electron runtime` needs an installed application. For `pe inspect`,
`sqlite schema` and `native query` the target is a single file.

| Command | Reports |
| --- | --- |
| `rev asar list <target>` | Files in an asar archive |
| `rev asar extract <target> <output>` | Extracts them to a new folder, without links or unsafe names |
| `rev js inventory <target>` | Modules, strings, routes and packages in JavaScript bundles |
| `rev electron ipc <target>` | IPC channels: who sends, who handles, what preload scripts expose |
| `rev electron surface <target>` | Windows, shortcuts, protocols and menus |
| `rev electron runtime <target>` | Electron version, fuses and native modules |
| `rev pe inspect <target>` | Headers, imports, exports and version details of an `.exe`, `.dll` or `.node` |
| `rev pe scan <target>` | Every such file in a folder |
| `rev design tokens <target>` | Colours, sizes, fonts, shadows and timings measured in style sheets |
| `rev sqlite schema <target>` | Tables, columns and indexes of a database; never its rows |
| `rev sqlite sources <target>` | Tables that the application's code creates |
| `rev app snapshot <target>` | The JavaScript, Electron, design and database analyses of one version, with a hash of every file in the archive and around it, to compare later. Takes a few minutes on a large application |
| `rev app diff <before> <after>` | What changed between two versions, each an application or a saved snapshot |
| `rev ledger validate <ledger>` | Checks a feature ledger; with `--against <target>` also its evidence and that it copies no text |
| `rev ledger render <ledger> <output>` | Writes a ledger as Markdown |
| `rev ledger parity <reference> <target>` | What your application covers of the reference |
| `rev ledger diff <before> <after>` | What changed between two ledgers |
| `rev native backends` | [External decompilers](docs/BACKENDS.md) that are configured |
| `rev native query <target> <capability>` | Asks one of them about a native binary |

Every command prints JSON with the result and its `limitations`: what the analysis could not see. Large results can be
narrowed or saved:

```sh
rev asar list app.asar --pointer /entries --contains preload --limit 20
rev app snapshot "C:/Program Files/Some App" --out some-app-1.4.json
rev app diff some-app-1.4.json "C:/Program Files/Some App"
```

`rev <command> --help` lists the options.

## Use it from an agent

`rev mcp` serves the operations over MCP (stdio). Tool names use an underscore: `electron_ipc`, `ledger_validate`.

```json
{
  "mcpServers": {
    "real-everything": {
      "command": "node",
      "args": ["/path/to/real-everything/dist/mcp/main.js", "--root", "/path/to/apps", "--write-root", "/path/to/reports"]
    }
  }
}
```

- `--root` names a folder that tools may read. It can be repeated; without it, only the current folder is readable.
- `--write-root` names a folder that tools may write to. Without it, tools that write files are not offered.
- A result over 100,000 bytes comes back as an outline. The agent then asks for a part with `view`, or saves it with
  `output_file`.

## Rules it follows

- **Targets are untrusted.** Files are parsed, never executed. Links are not followed, names that would leave the output
  folder are skipped, and sizes, depths and counts are limited.
- **Facts, not content.** Results hold names, positions, sizes and short excerpts. Values that look like keys, tokens or
  passwords are replaced by `[redacted]`. This is a safeguard, not a guarantee: read a report before you share it.
- **Limits are stated.** What minified or computed code hides is listed, not guessed.

Analysing software may be restricted by its licence or by law. Make sure that you may do it. Real-Everything does not
bypass logins, licences or protections, and this repository holds no material from any analysed application: tests use
small files made for the purpose.

## Develop

```sh
npm run check   # types and tests
npm run build
```

An operation is one `defineOperation` call listed in [`src/registry.ts`](src/registry.ts); the command line and the MCP
server take their options from its schema. The [benchmark](docs/BENCHMARK.md) compares the toolkit with the projects it
learns from.

[MIT](LICENSE). Licences of dependencies: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
