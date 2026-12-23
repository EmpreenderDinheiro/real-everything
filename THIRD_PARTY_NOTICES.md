# Third-party notices

Real-Everything is licensed under [MIT](LICENSE). The packages it depends on keep their own licences and copyright.

## Runtime npm dependencies

These are the non-development entries of [`package-lock.json`](package-lock.json): what `npm install` puts beside the
toolkit. The licence names come from the `license` field of each installed `package.json` after `npm ci`. Each
package's licence text and copyright line are in its own directory under `node_modules`; this repository does not
copy or bundle that code. Regenerate this list when the lock file changes.

98 packages: 86 MIT, 8 ISC, 3 BSD-3-Clause, 1 BSD-2-Clause.

### Direct

| Package | Version | Licence |
| --- | --- | --- |
| `@modelcontextprotocol/sdk` | 1.32.3 | MIT |
| `acorn` | 8.19.2 | MIT |
| `postcss` | 8.5.35 | MIT |
| `postcss-value-parser` | 4.2.0 | MIT |
| `zod` | 4.6.7 | MIT |

### Transitive

| Package | Version | Licence |
| --- | --- | --- |
| `@hono/node-server` | 2.1.13 | MIT |
| `accepts` | 2.0.0 | MIT |
| `ajv` | 8.20.0 | MIT |
| `ajv-formats` | 3.0.1 | MIT |
| `body-parser` | 2.4.0 | MIT |
| `bytes` | 3.1.2 | MIT |
| `call-bind-apply-helpers` | 1.0.2 | MIT |
| `call-bound` | 1.0.4 | MIT |
| `content-disposition` | 2.0.1 | MIT |
| `content-type` | 1.0.5 | MIT |
| `content-type` | 2.1.0 | MIT |
| `cookie` | 0.7.2 | MIT |
| `cookie-signature` | 1.2.2 | MIT |
| `cors` | 2.8.6 | MIT |
| `cross-spawn` | 7.1.2 | MIT |
| `debug` | 4.4.3 | MIT |
| `depd` | 2.0.0 | MIT |
| `dunder-proto` | 1.0.1 | MIT |
| `ee-first` | 1.1.1 | MIT |
| `encodeurl` | 2.0.3 | MIT |
| `es-define-property` | 1.0.1 | MIT |
| `es-errors` | 1.3.0 | MIT |
| `es-object-atoms` | 1.1.2 | MIT |
| `escape-html` | 1.0.3 | MIT |
| `etag` | 1.8.1 | MIT |
| `eventsource` | 3.0.7 | MIT |
| `eventsource-parser` | 3.1.1 | MIT |
| `express` | 5.3.0 | MIT |
| `express-rate-limit` | 8.7.6 | MIT |
| `fast-deep-equal` | 3.1.3 | MIT |
| `fast-uri` | 3.1.9 | BSD-3-Clause |
| `finalhandler` | 2.1.1 | MIT |
| `forwarded` | 0.2.0 | MIT |
| `fresh` | 2.0.0 | MIT |
| `function-bind` | 1.1.2 | MIT |
| `get-intrinsic` | 1.3.0 | MIT |
| `get-proto` | 1.0.1 | MIT |
| `gopd` | 1.2.0 | MIT |
| `has-symbols` | 1.1.0 | MIT |
| `hasown` | 2.0.4 | MIT |
| `hono` | 4.13.28 | MIT |
| `http-errors` | 2.0.1 | MIT |
| `iconv-lite` | 0.7.3 | MIT |
| `inherits` | 2.0.4 | ISC |
| `ip-address` | 10.7.8 | MIT |
| `ipaddr.js` | 1.9.1 | MIT |
| `is-promise` | 4.0.0 | MIT |
| `isexe` | 2.0.0 | ISC |
| `jose` | 6.3.1 | MIT |
| `json-schema-traverse` | 1.0.0 | MIT |
| `json-schema-typed` | 8.0.2 | BSD-2-Clause |
| `math-intrinsics` | 1.1.0 | MIT |
| `media-typer` | 1.1.1 | MIT |
| `merge-descriptors` | 2.0.0 | MIT |
| `mime-db` | 1.54.0 | MIT |
| `mime-types` | 3.0.2 | MIT |
| `ms` | 2.1.3 | MIT |
| `nanoid` | 3.3.20 | MIT |
| `negotiator` | 1.1.0 | MIT |
| `object-assign` | 4.1.1 | MIT |
| `object-inspect` | 1.14.0 | MIT |
| `on-finished` | 2.4.2 | MIT |
| `once` | 1.4.0 | ISC |
| `parseurl` | 1.3.3 | MIT |
| `path-key` | 3.1.1 | MIT |
| `path-to-regexp` | 8.4.2 | MIT |
| `picocolors` | 1.1.1 | ISC |
| `pkce-challenge` | 5.0.2 | MIT |
| `proxy-addr` | 2.0.8 | MIT |
| `qs` | 6.17.2 | BSD-3-Clause |
| `range-parser` | 1.3.0 | MIT |
| `raw-body` | 3.0.2 | MIT |
| `require-from-string` | 2.0.2 | MIT |
| `router` | 2.3.0 | MIT |
| `safer-buffer` | 2.1.2 | MIT |
| `send` | 1.2.1 | MIT |
| `serve-static` | 2.2.1 | MIT |
| `setprototypeof` | 1.2.0 | ISC |
| `shebang-command` | 2.0.0 | MIT |
| `shebang-regex` | 3.0.0 | MIT |
| `side-channel` | 1.1.1 | MIT |
| `side-channel-list` | 1.0.1 | MIT |
| `side-channel-map` | 1.0.1 | MIT |
| `side-channel-weakmap` | 1.0.2 | MIT |
| `source-map-js` | 1.3.0 | BSD-3-Clause |
| `statuses` | 2.0.2 | MIT |
| `toidentifier` | 1.0.1 | MIT |
| `type-is` | 2.1.0 | MIT |
| `unpipe` | 1.0.0 | MIT |
| `vary` | 1.1.2 | MIT |
| `which` | 2.0.2 | ISC |
| `wrappy` | 1.0.2 | ISC |
| `zod-to-json-schema` | 3.25.2 | ISC |

Development dependencies (`typescript`, `@types/node` and what they pull in) are not installed with the toolkit and are
not listed.

## Projects studied: ideas, no code

[`docs/BENCHMARK.md`](docs/BENCHMARK.md) compares the toolkit with three MIT projects:

- [morluto/rea](https://github.com/morluto/rea), Copyright (c) 2026 morluto
- [giveen/decomp.anything](https://github.com/giveen/decomp.anything), Copyright (c) 2026 Sam Wolfs
- [protonspy/harness-for-rea](https://github.com/protonspy/harness-for-rea), Copyright (c) 2026 Mateus Andrade

Ideas were taken from them. No source code, data table, prompt, image or other file of theirs is included in this
repository, so none of their notices applies to it today. Their names identify those projects; they imply no
affiliation or endorsement, and their names and logos are not used as ours.

## If code is reused later

Copying or adapting anything from another project, including these three, takes all of the following in the same
change:

1. Check that its licence allows it and is compatible with distribution under MIT.
2. Keep the original copyright line and the full licence text (for MIT: both, in all copies or substantial portions),
   in a `licenses/` directory that is added to the `files` list of [`package.json`](package.json) so it ships.
3. Say at the top of the file, or next to the copied block, where it came from (repository, path, commit) and what
   was changed.
4. Add an entry to this file. Keep any `NOTICE` file the licence requires, and record third-party material that the
   source project had itself copied from elsewhere.
