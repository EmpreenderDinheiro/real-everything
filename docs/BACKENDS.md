# Native decompiler back ends

Real-Everything does not decompile native code. It asks an external tool that does, through a small interface
([`src/native/backend.ts`](../src/native/backend.ts)):

| Capability | Question |
| --- | --- |
| `functions` | Which functions are there? |
| `decompile` | What does the function at this address or with this name do, as pseudocode? |
| `disassemble` | The same, as instructions |
| `references` | Who uses this address or name? |
| `strings` | Which strings are there? |

## Connect a tool that speaks MCP

Write a configuration file and point the `REV_BACKENDS` environment variable at its absolute path:

```json
{
  "backends": [
    {
      "id": "my-decompiler",
      "kind": "mcp-stdio",
      "command": "C:/path/to/server.exe",
      "args": ["--stdio"],
      "timeoutMs": 300000,
      "capabilities": {
        "functions": { "tool": "list_functions", "arguments": { "path": "{file}" } },
        "decompile": { "tool": "decompile", "arguments": { "path": "{file}", "address": "{address}", "symbol": "{name}" } }
      }
    }
  ]
}
```

Use the tool and argument names of your server; the ones above are examples. `{file}`, `{address}` and `{name}` are
filled in per question, and an argument whose value was not given is left out. Every capability needs `{file}` in its
arguments, and a question with an address or name that no argument takes is refused.

`command` must be an absolute path, so that a program in the folder being analysed is never picked up by name. The
program starts in the folder of the configuration file, so relative paths in `args` are read from there. When the
question is over, or `timeoutMs` passes, the program and everything it started are stopped. At most two run at a time.

On Windows this is a hard stop, so a server cannot save anything on the way out, and it adds a second or two to every
question. It cannot find what a wrapper started once the wrapper itself has ended: let the wrapper wait for the server.
On Linux and macOS, Ctrl+C on `rev` does not reach the program, which then has to end by itself when its input closes.

The values are put in as they are. `{name}` inside a longer script or command-line argument is not escaped, and a name
can come from the analysed program: pass it as an argument of its own.

Then:

```sh
rev native backends --probe
rev native query program.exe decompile --address 0x140001000
```

The file names programs to start, so it is read only from the environment of the person starting `rev`. No operation
accepts it as input, and a file inside an analysed folder is never used.

The adapter is tested against an MCP server in this repository. No particular decompiler has been tested with it yet.

Every question starts the server, asks once and stops it. A server that must be told to open a file first, and only then
answers questions about it, needs a small wrapper that does both in one tool call.

## Write another kind

Implement `NativeBackend` and pass it in `OperationContext.backends`, or add a `kind` to the configuration schema.
