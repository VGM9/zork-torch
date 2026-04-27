# zork-torch

**Session identity and torch delivery for VS Code multi-agent workspaces.**

## The Problem

In a multi-agent VS Code workspace, each agent session needs its own persistent identity context (the "torch") injected at the start of every turn. The naive approach — using workbench commands to re-attach files after each turn — fails because those commands target the *focused panel*, not the specific session that made the request.

The result: torch goes to the wrong agent. Cross-session contamination.

## The Concept

Named after the Zork light source. You carry a torch. Without it, you are in darkness (you don't know who you are). The torch must stay *with you* — it can't be handed to someone else just because they happened to be looking at you.

**Torch = a file attached to a specific agent session that tells that agent who it is.**

The key insight: attachment via `applyTo` pattern in `.instructions.md` files is the correct primitive. VS Code's harness fires the instructions for the session that opened the workspace — not whoever is focused. The `hermes_attach_file` LM tool, when called by an agent, executes in *that agent's* execution context, making content injection reliable regardless of panel focus.

## Architecture

```
_/.torch                     ← torch file, identity context for this session
 ↑
applyTo: '**/_/.torch'       ← fires on workspace open for the session that owns _/
 ↑
AGENT_TORCH.instructions.md  ← the instruction that loads torch on workspace open
```

For recovery (torch was lost, e.g. after VS Code reload):
```
_/.vscode/hermes-inbox/session.attach   ← written by another agent or the user
_/.vscode/hermes-inbox/session.pin      ← contains transcriptId + workspaceStorageId
 ↑
vgm9.hermes-0.1.0                       ← VS Code extension, reads inbox, attaches file
 ↑
hermes_attach_file LM tool              ← agent calls this to re-read torch content
```

## This Repository

- `patches/hermes/` — documented diff of all changes made to `vgm9.hermes-0.1.0` during development. Each change assessed for inclusion.
- `design/` — concept documents, architecture decisions, API contracts.
- `issues/` — tracked work items before GitHub repo is established.

## Status

Early-stage. The hermes extension (`vgm9.hermes-0.1.0`) has been restored to its baseline (`src/extension.ts`). Patches from development work are saved in `patches/` for individual review.

See `patches/CHANGES.md` for the full change inventory and assessment.
