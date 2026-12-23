# Feature ledgers

A feature ledger is a JSON file that says what an application does, in the analyst's own words, with a pointer to the
place that shows it. The application you study and the one you build use the same format, so they can be compared.

The format is defined in [`src/ledger/schema.ts`](../src/ledger/schema.ts).

```json
{
  "format": "real-everything/feature-ledger",
  "formatVersion": 1,
  "subject": { "name": "Sample Notes", "version": "2.1.0", "platform": "win32" },
  "method": "Static reading of the installed files. The application was not run.",
  "areas": [{ "id": "notes", "name": "Notes" }],
  "features": [
    {
      "id": "notes.autosave",
      "area": "notes",
      "title": "Notes save themselves",
      "description": "Changes are stored on this computer shortly after typing stops.",
      "kind": "feature",
      "status": "present",
      "confidence": "confirmed",
      "priority": "must",
      "behaviour": ["A failed save is tried again, and the note is marked as not saved until then."],
      "measures": [{ "name": "Delay after the last key", "value": "800 ms" }],
      "acceptance": ["Text typed one second before the application is closed is there when it opens again."],
      "evidence": [{ "file": "dist/main.js", "line": 120, "column": 8, "note": "Timer that starts the save" }]
    }
  ],
  "unknowns": [{ "question": "What happens when the disk is full?", "howToSettle": "Try it with a small volume." }]
}
```

## What the fields claim

| Field | Values |
| --- | --- |
| `status` | `present`, `partial`, `gated` (behind a flag, plan or role), `planned`, `absent` |
| `confidence` | `confirmed`: the code at the evidence shows it. `inferred`: concluded from it; say what is open in `gaps`. `unverified`: not shown |
| `priority` | How much it matters for the application you build: `must`, `should`, `could` |

`rev ledger validate <ledger> --against <application>` checks the format, that identifiers and references agree, that
every evidence position exists in that application, and that no eight words in a row are copied from it. It does not
judge whether a statement is true: open the evidence for that.

## Compare your application

Write a ledger for your own application, with evidence in your own code or tests. A feature covers a reference feature
when it has the same `id` or names it in `matches`:

```json
{ "id": "editor.save", "matches": ["notes.autosave"], "status": "present", "confidence": "confirmed", "evidence": [{ "file": "test/save.test.ts", "line": 14 }] }
```

(Shortened: `area`, `title`, `description` and `kind` are required too.)

`rev ledger parity reference.json yours.json --markdown parity.md` then gives each reference feature a state:

| State | Meaning |
| --- | --- |
| `covered` | Claimed as present, with evidence |
| `partial` | Claimed with evidence, but partial or gated |
| `unproven` | Claimed without evidence |
| `planned` | Only planned |
| `missing` | Not claimed. Features with a similar title are suggested, never counted |

Features that the reference only plans or lacks are left out of the total.

## Keep it clean

A ledger is meant to be handed to people who have not seen the analysed code. Describe behaviour, structure, sizes and
short interface labels. Leave out code or a translation of it, internal names, prompts, help and marketing texts,
images, sounds, fonts and keys. Keep ledgers of other people's software out of this repository.
