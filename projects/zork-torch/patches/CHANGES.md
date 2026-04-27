# hermes extension — 1.2.Q changes inventory

Baseline: `vgm9.hermes-0.1.0/src/extension.ts` (original TypeScript source, installed VSIX Feb 14 2026)
Modified: `vgm9.hermes-0.1.0/out/extension.js` (compiled JS, hand-edited across multiple sessions)
Saved artifact: `hermes-ext-1.2Q-r1.js` (state at time of restoration, 2026-04-27)

Restoration target: `src/extension.ts` recompiled to `out/extension.js`.

---

## REMOVED from original — things in src/extension.ts that my version deleted

### R1. `pinnedAttachments` Map
- **Original**: `const pinnedAttachments = new Map<string, { filePath, transcriptId, lastEventType }>()`
- **Why removed today**: The Map was used by `setupPinnedReattach` (below). When that was removed, the Map became dead weight.
- **Status**: Remove with `setupPinnedReattach`. The concept of per-turn transcript watching was the wrong approach.

### R2. `setupPinnedReattach(context, transcriptId, filePath)` function
- **Original**: Watched the transcript file for `assistant.turn_end` events, then re-called `attachToSession` after each agent turn.
- **Why removed today**: This is the ROOT CAUSE of the cross-session contamination bug. `attachToSession` calls `workbench.action.chat.open { attachFiles }`, which targets the FOCUSED panel at time of execution — not the intended session. When the user switched to another panel between turns, torch went to the wrong session.
- **Replacement**: The `hermes_attach_file` LM tool (called inside the agent's own execution context) is the correct mechanism. Async transcript watching is fundamentally unreliable for this use case.
- **Status**: Do not restore. Design a better mechanism in zork-torch.

### R3. `getTranscriptPath(transcriptId)` function
- **Original**: Walked `%APPDATA%/Code/User/workspaceStorage/*/GitHub.copilot-chat/transcripts/{id}.jsonl` to find a transcript by ID.
- **Why removed**: Used only by `setupPinnedReattach`. No other consumer.
- **Status**: Useful utility — likely needed in zork-torch but belongs in a library module, not the extension.

### R4. `pinnedAttachments.clear()` in `deactivate()`
- **Original**: `deactivate()` called `pinnedAttachments.clear()`
- **Why removed**: Map was removed.
- **Status**: Remove with Map.

### R5. `setupPinnedReattach` call in attach handler
- **Original**: After successful attach, if `transcriptId` present, called `setupPinnedReattach(context, transcriptId, filePath)` + deleted .pin + wrote `OK: attached+pinned`.
- **Why removed**: Same as R2 above.
- **Status**: Remove.

---

## ADDED vs original — things in my version not in src/extension.ts

### A1. Module-level state variables
```javascript
let currentContext = null;
let currentInboxPath = null;
let currentWorkspaceRoot = null;
let extensionNeedsReload = false;
```
- **Rationale**: Needed by helper functions (`areAllSessionsIdle`, `checkAndReload`, startup scan) that run outside `activate()` closure scope.
- **Problem**: Stateful singleton pattern — breaks if extension is deactivated/reactivated without process restart.
- **Status**: Keep if `areAllSessionsIdle`/`checkAndReload` are kept. Remove otherwise.

### A2. `getTranscriptLastEvent(transcriptPath)` function
- **Purpose**: Reads the `type` field from the last complete JSON line in a transcript `.jsonl` file.
- **Used by**: `areAllSessionsIdle`
- **Status**: Useful utility. Keep alongside `areAllSessionsIdle` if that is kept.

### A3. `areAllSessionsIdle()` function
- **Purpose**: Reads `config/agent-sessions-OTTOBOT.json` session registry, checks each registered session's transcript for the last event type. Returns true if all sessions show `assistant.turn_end` or `session.start`.
- **Used by**: `checkAndReload` (to gate window reloads)
- **Status**: Tied to the self-reload watcher (A7). If A7 is accepted, this is needed. If A7 is rejected, remove this too.
- **Issue**: OTTOBOT-hardcoded filename (`agent-sessions-OTTOBOT.json`). Should be parameterized.

### A4. `checkAndReload()` function
- **Purpose**: When `extensionNeedsReload = true` (set by self-reload watcher A7), polls every 10s via `setTimeout` until `areAllSessionsIdle()` is true, then calls `workbench.action.reloadWindow`.
- **Status**: Tied to A7. **WARNING**: This function may be the cause of the VS Code window blanking bug reported by user. If the session registry check returns `true` unexpectedly, it will trigger a window reload at any time. Needs investigation before accepting.

### A5. Old watcher disposal on re-activation
```javascript
if (watcher) { watcher.dispose(); watcher = undefined; }
if (attachWatcher) { attachWatcher.dispose(); attachWatcher = undefined; }
extensionNeedsReload = false;
```
- **Rationale**: The original `activate()` did not dispose old watchers before creating new ones, which would leak listeners on re-activation.
- **Status**: KEEP — this is a genuine bug fix. VS Code does call `activate()` again in some circumstances. Without this, watchers accumulate.

### A6. Named `handleAttach` function with dual `onDidCreate` + `onDidChange` registration
- **Original**: Inline anonymous function on `attachWatcher.onDidCreate` only.
- **Rationale**: `create_file` tool (VS Code / agent file creation API) writes the file name first, then flushes content in a separate event. Without `onDidChange`, the first `onDidCreate` fires with empty content, and the `.attach` is processed as "empty" and deleted. Subsequent write never triggers.
- **Also added**: `if (!fs.existsSync(inboxUri.fsPath)) return;` guard to prevent double-processing when both `onDidCreate` and `onDidChange` fire for the same file.
- **Status**: KEEP — real bug fix. The race condition is real on Windows.

### A7. Startup scan on `activate()`
- **Purpose**: Reads all `.attach` files already in inbox at activation time, processes them via `handleAttach`. This handles "resurrection" — if the extension was reloaded while torch files were in the inbox.
- **Status**: KEEP — correct behavior. Without this, a stale `.attach` file from before a reload will never be processed.

### A8. Self-reload watcher
```javascript
const selfWatcher = vscode.workspace.createFileSystemWatcher(
    new vscode.RelativePattern(context.extensionUri, 'out/extension.js')
);
selfWatcher.onDidChange(() => { extensionNeedsReload = true; checkAndReload(); });
```
- **Rationale**: When the agent edits the extension JS, VS Code doesn't auto-reload — the old code keeps running. This watcher detects the file change and triggers a `reloadWindow` when sessions are idle.
- **Problem**: The `areAllSessionsIdle()` check may return `true` incorrectly (e.g., registry file absent or stale), causing a reload at the wrong moment. **Likely cause of the window blanking bug.**
- **Status**: REVIEW CAREFULLY. The intent is correct but the implementation is fragile. If `checkAndReload` is defective, the self-reload watcher should be removed for now.

### A9. Null guards on `vscode.window.tabGroups`
- **Original**: No null guards — `vscode.window.tabGroups.all` called unconditionally.
- **My version**: `if (!vscode.window.tabGroups) return null;` in `findTabForSession` and `getCurrentTabState`.
- **Rationale**: `vscode.window.tabGroups` was added in VS Code 1.60. Older versions (or non-standard builds) could throw.
- **Status**: KEEP — defensive programming, no downside.

### A10. LM tool: return file content instead of just confirming attach
- **Original**: Called `workbench.action.chat.attachFile` and returned `"Attached: {path}"`.
- **My version**: Reads file content with `fs.readFileSync`, returns it as `LanguageModelTextPart` inside the content, ALSO attempts `workbench.action.chat.open { attachFiles }` as a secondary best-effort.
- **Rationale**: `workbench.action.chat.attachFile` command doesn't work (wrong command name — not registered in VS Code API). More importantly, returning the file CONTENT means the agent gets their identity injected regardless of panel focus. This is the correct architecture.
- **Status**: KEEP — this is the key architectural insight. File content return = reliable identity injection. UI attachment = best-effort decoration.

### A11. `handleAttach` content-not-yet-flushed guard  
- **Original**: Empty `filePath` → wrote `ERROR: empty file` to `.result` + returned.
- **My version**: Empty `filePath` → silently returns (no error written). The `onDidChange` re-fire will deliver the content.
- **Status**: KEEP — the original would write an error result and exit; the subsequent `onDidChange` would then find the `.result` file already written and try to process a deleted `.attach`. My version correctly defers.

### A12. Early `.attach` and `.pin` deletion (before attachToSession)
- **Original**: Called `attachToSession` first, then `fs.unlinkSync` after.
- **My version**: Unlocks `.attach` and `.pin` BEFORE calling `attachToSession`.
- **Rationale**: Prevents double-processing if `onDidChange` fires again while `attachToSession` is running (async). The `if (!fs.existsSync(...)) return;` guard at top of `handleAttach` handles this.
- **Status**: KEEP — correct approach for idempotent processing.

---

## Summary assessment

| # | Change | Assessment |
|---|--------|------------|
| R1 | Remove `pinnedAttachments` | **ACCEPT** — dependent on R2 |
| R2 | Remove `setupPinnedReattach` | **ACCEPT** — was the bug source |
| R3 | Remove `getTranscriptPath` | **ACCEPT** — dead code without R2. But save utility for zork-torch. |
| R4 | Remove `pinnedAttachments.clear()` | **ACCEPT** |
| R5 | Remove `setupPinnedReattach` call | **ACCEPT** |
| A1 | Module-level state | **CONDITIONAL** — needed only if A4/A7 kept |
| A2 | `getTranscriptLastEvent` | **CONDITIONAL** — needed only if A3 kept |
| A3 | `areAllSessionsIdle` | **CONDITIONAL** — needed only if A4 kept |
| A4 | `checkAndReload` | **REVIEW** — probable window blanking source |
| A5 | Watcher disposal on re-activation | **ACCEPT** — genuine bug fix |
| A6 | Dual onDidCreate+onDidChange, named `handleAttach` | **ACCEPT** — real race condition fix |
| A7 | Startup scan | **ACCEPT** — correct behavior |
| A8 | Self-reload watcher | **REVIEW** — may cause blanking bug; depends on A4 |
| A9 | Null guards on tabGroups | **ACCEPT** — defensive, no downside |
| A10 | LM tool: return file content | **ACCEPT** — correct architecture |
| A11 | Empty content guard: silent return | **ACCEPT** — works with dual-event handler |
| A12 | Early file deletion | **ACCEPT** — correct for idempotency |

### Minimum viable patch (after removing R1-R5, keeping clear wins)
Accept: A5, A6, A7, A9, A10, A11, A12
Reject (pending investigation): A1, A2, A3, A4, A8 — the reload machinery

This gives an extension that: handles the race condition (A6), processes inbox at startup (A7), provides defensive null guards (A9), and returns torch content reliably (A10) — without the risky automatic window reloading.
