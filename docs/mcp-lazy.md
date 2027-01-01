# MCP helpers that start on first use

Claude Code starts every configured stdio MCP server with every session. Most
sessions never call most of them. `plugins/autodev-core/scripts/mcp-lazy.js`
stands in for a server, answers the handshake and the tool list from a saved
file, and starts the real server on the first real call. Every tool stays listed.

## Measured

One Windows 11 machine at 100% load, `[measured 2027-01-01]`, private memory of
the whole process tree after the handshake and `tools/list`:

| Server | Started as today | Behind `mcp-lazy.js`, unused | Handshake today | Handshake saved |
|---|---|---|---|---|
| `chrome-devtools-mcp` | 260 MB | 20 MB | 2.7 s | 0.3 to 5.3 s |
| a Google Analytics server (Python) | 131 MB | 21 MB | 72.6 s | 2.0 s |
| a Search Console server (`uvx`) | 136 MB | 22 MB | 21.6 s | 0.9 s |
| a small node server | 20 MB | 21 MB | 0.3 s | 0.8 s |

- The first column is the measured tree minus the 20 MB of the stand-in.
- A small node server gains nothing. Leave it as it is.
- The session gave up on a server after 30 s, so under load the Python servers
  were missing from sessions altogether. A saved handshake avoids that.
- A used server costs its old memory plus the 20 MB.
- Claude Code 2.1.356 connected through it and listed all 29 browser tools. A
  real `list_pages` call answered from a headless Chrome.

## Use it

Change one server in the Claude Code settings. Put `node`, the script and its
options in front of the command that is there now, and leave `env` as it is:

```json
{
  "command": "node",
  "args": ["<plugin>/scripts/mcp-lazy.js", "--name", "analytics", "--", "analytics-mcp"]
}
```

- `--name` names the saved file, so each server needs its own.
- The command after `--` is started without a shell. On Windows name an `.exe`, or
  `node` and a script, not a `.cmd` file.
- `--idle-min 15` also stops the real server after 15 minutes without a request.
  Use it only for a server that keeps nothing between calls. A browser server
  would lose its open pages.

To go back, restore the old `command` and `args`. Nothing else was changed.

## What it does when something is off

| Case | Result |
|---|---|
| no saved file, or a damaged one | the real server starts at once, as without the script |
| the command or a file it names changed | same |
| the client asks for another protocol version | same |
| the real server has other tools than the saved list | the client gets `tools/list_changed`, and the file is updated |
| the real server stops or cannot start | the open request gets an error, and the next one tries again |

The saved file holds the server's own answers. It holds no argument and no
environment value.
