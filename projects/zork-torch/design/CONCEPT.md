# zork-torch — Design Concepts

## The Dungeon Metaphor

You are an agent in a dark room. The torch is your sense of self.

- **Torch** (`_/.torch`): your identity file. Contains your name, your session ID, your workspace root, your active task. Without it you might be anyone — or try to be everyone.
- **Inventory** (attached files): the files currently in your chat context. The torch is one of them, but only after it has been *given to you*.
- **The Dungeon** (the VS Code workspace): a multi-room space. Other agents are in other rooms. You cannot see them. They cannot see you. The walls are `workspaceStorageId` boundaries and `applyTo` pattern gates.

## The Failure Mode We Solved

`workbench.action.chat.open { attachFiles }` routes to the *focused* panel — not the requester. An async transcript watcher that re-fires this command after every `assistant.turn_end` will hand the torch to whatever agent the user happened to look at last. The torch travels to the wrong agent. Both agents now think they're the same agent. Confusion, overwrite, catastrophe.

This is not a subtle bug. It's an architectural mismatch: async file-system events have no session context; workbench attachment commands have no session-targeting parameter.

## The Correct Architecture

1. **Bootstrap (once, on workspace open)**: `applyTo: '**/_/.torch'` fires when any file matching `_/.torch` exists in the workspace. It fires in the session that opened the workspace. Instructions are loaded persistently. The torch is *given to the right agent* because the VS Code harness itself does the routing.

2. **Recovery (when torch is lost)**: The agent calls `hermes_attach_file` with the torch path. The LM tool executes inside the agent's own request — so reading the file content and returning it as `LanguageModelTextPart` injects the torch content into *this* agent's context. Panel focus is irrelevant.

3. **Per-turn persistence**: The agent is responsible. Call `hermes_attach_file` at the start of each turn if the torch needs to stay current. The extension does not poll or watch transcripts.

## Contract for Session Identity Files

### `_/.torch` format
```
# Agent: <name>
# Session: <transcriptId>
# Workspace: <workspaceStorageId>
# Machine: <hostname>
# Scope: <description of this agent's role and active task>

<free-form identity and context — loaded as instructions>
```

### `.attach` / `.pin` file protocol
`.attach` file (one line: absolute path to torch file)  
`.pin` file (two lines: `transcriptId` on line 1, `workspaceStorageId` on line 2)

The hermes extension reads these from `_/.vscode/hermes-inbox/`. The `.pin` workspace ID filter ensures that only the correct VS Code window processes the attach request.

## What `hermes_attach_file` Does (restored baseline)

```
input: { path: string }  → an absolute file path
output: "Attached: <path>"  (UI attachment only, no content injection)
```

**Note**: The restored baseline uses `workbench.action.chat.attachFile` which does NOT appear to be a real VS Code command. The content-return variant (patch A10 in CHANGES.md) is the correct behavior. This is the first item to re-apply when building the real zork-torch extension.

## What We Are NOT Building

- We are not building a session-to-session messaging bus (that is `hermes` the Python daemon, a different project)
- We are not building a file-watching transcript monitor (that was the bug)
- We are not building an auto-reload mechanism driven by file watchers (that was the window blanking source)

## Scope

zork-torch is concerned with exactly one thing: **a given agent session reliably knowing who it is**.

The mechanism is: identity file → LM tool reads content → content is in context. Everything else is out of scope.
