// PATCH ARTIFACT — hermes vgm9.hermes-0.1.0 out/extension.js
// State: as modified by 1.2.Q across multiple sessions (pre-compaction + this session)
// Saved: 2026-04-27 before restoration to src/extension.ts baseline
// See CHANGES.md in this folder for what changed and why.
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.activate = activate;
exports.deactivate = deactivate;
const vscode = require("vscode");
const fs = require("fs");
const path = require("path");
let watcher;
let attachWatcher;
// Module-level state set by activate() so helper functions can reference it
let currentContext = null;
let currentInboxPath = null;
let currentWorkspaceRoot = null;
let extensionNeedsReload = false;
// Extract the workspace storage ID from context.storageUri
// storageUri looks like: file:///C:/Users/.../workspaceStorage/{id}/vgm9.hermes-0.1.0/
function getWorkspaceStorageId(context) {
    if (!context.storageUri) return null;
    const p = context.storageUri.fsPath.replace(/\\/g, '/');
    const parts = p.split('/');
    const idx = parts.indexOf('workspaceStorage');
    return idx >= 0 ? parts[idx + 1] : null;
}
// Find an open editor tab whose input URI contains the session ID
function findTabForSession(sessionId) {
    if (!vscode.window.tabGroups) return null;
    for (const group of vscode.window.tabGroups.all) {
        for (const tab of group.tabs) {
            const input = tab.input;
            if (input && typeof input === 'object') {
                const uri = input.uri || input.resource;
                if (uri && uri.toString().toLowerCase().includes(sessionId.toLowerCase())) {
                    return { group, tab, uri };
                }
            }
        }
    }
    return null;
}
// Save current active tab state (group index + tab URI) for later restoration
function getCurrentTabState() {
    if (!vscode.window.tabGroups) return { groupIdx: -1, uri: null };
    const allGroups = vscode.window.tabGroups.all;
    const activeGroup = vscode.window.tabGroups.activeTabGroup;
    const groupIdx = allGroups.indexOf(activeGroup);
    const activeTab = activeGroup?.activeTab;
    const input = activeTab?.input;
    const uri = (input && typeof input === 'object') ? (input.uri || input.resource) : null;
    return { groupIdx, uri: uri || null };
}
// Read the type field of the last complete JSON line in a transcript file
function getTranscriptLastEvent(transcriptPath) {
    try {
        const fd = fs.openSync(transcriptPath, 'r');
        const stat = fs.fstatSync(fd);
        const chunkSize = Math.min(4096, stat.size);
        const buf = Buffer.alloc(chunkSize);
        fs.readSync(fd, buf, 0, chunkSize, stat.size - chunkSize);
        fs.closeSync(fd);
        const lines = buf.toString('utf-8').split('\n').map(l => l.trim()).filter(l => l.length > 0);
        for (let i = lines.length - 1; i >= 0; i--) {
            try { return JSON.parse(lines[i]).type || ''; } catch (_) {}
        }
    } catch (_) {}
    return '';
}
// Check if all known agent sessions are idle (last event = assistant.turn_end or session.start)
function areAllSessionsIdle() {
    // Check session registry
    if (currentWorkspaceRoot) {
        const registryPath = path.join(currentWorkspaceRoot, 'config', 'agent-sessions-OTTOBOT.json');
        if (fs.existsSync(registryPath)) {
            try {
                const registry = JSON.parse(fs.readFileSync(registryPath, 'utf-8'));
                const sessions = registry.sessions || [];
                const transcriptsBase = registry.transcriptsPath;
                for (const session of sessions) {
                    if (!session.transcriptId || !transcriptsBase) continue;
                    const tPath = path.join(transcriptsBase, `${session.transcriptId}.jsonl`);
                    if (fs.existsSync(tPath)) {
                        const evt = getTranscriptLastEvent(tPath);
                        if (evt && evt !== 'assistant.turn_end' && evt !== 'session.start') return false;
                    }
                }
            } catch (_) {}
        }
    }
    return true;
}
// Trigger a window reload when all sessions are idle; called from self-watcher
// Polls every 10s until sessions idle, then reloads.
async function checkAndReload() {
    if (!extensionNeedsReload) return;
    if (!areAllSessionsIdle()) {
        console.log('[HERMES] Reload pending — sessions still active, polling in 10s');
        setTimeout(checkAndReload, 10000);
        return;
    }
    extensionNeedsReload = false;
    console.log('[HERMES] All sessions idle — reloading window');
    try {
        await vscode.commands.executeCommand('workbench.action.reloadWindow');
    } catch (err) {
        console.error('[HERMES] reloadWindow failed:', err);
        extensionNeedsReload = true;
        setTimeout(checkAndReload, 10000);
    }
}
// Attach a file to the correct chat session, managing focus around it
async function attachToSession(filePath, sessionId) {
    const targetUri = vscode.Uri.file(filePath);
    // Try to find the session as an editor tab
    const sessionTab = findTabForSession(sessionId);
    if (sessionTab) {
        // Save current focus state
        const prevState = getCurrentTabState();
        try {
            // Focus the session's editor tab
            await vscode.commands.executeCommand('vscode.open', sessionTab.uri);
        } catch (_) { /* ignore if vscode.open doesn't work for this tab type */ }
        // Attach
        await vscode.commands.executeCommand('workbench.action.chat.open', { attachFiles: [targetUri] });
        // Restore previous focus
        try {
            if (prevState.uri) {
                await vscode.commands.executeCommand('vscode.open', prevState.uri);
            } else if (prevState.groupIdx >= 0) {
                const focusCmds = [
                    'workbench.action.focusFirstEditorGroup',
                    'workbench.action.focusSecondEditorGroup',
                    'workbench.action.focusThirdEditorGroup',
                ];
                if (focusCmds[prevState.groupIdx]) {
                    await vscode.commands.executeCommand(focusCmds[prevState.groupIdx]);
                }
            }
        } catch (_) { /* ignore restore failures */ }
    } else {
        // Session not found as editor tab — sidebar or panel. Just attach to active chat.
        await vscode.commands.executeCommand('workbench.action.chat.open', { attachFiles: [targetUri] });
    }
}
function activate(context) {
    console.log('[HERMES] Activated v0.2.0');
    // Dispose old watchers and clear stale state on re-activation
    if (watcher) { watcher.dispose(); watcher = undefined; }
    if (attachWatcher) { attachWatcher.dispose(); attachWatcher = undefined; }
    extensionNeedsReload = false;
    const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!workspaceRoot)
        return;
    // Store in module-level state for helpers
    currentContext = context;
    currentWorkspaceRoot = workspaceRoot;
    currentInboxPath = path.join(workspaceRoot, '_', '.vscode', 'hermes-inbox');
    try {
        if (!fs.existsSync(currentInboxPath)) {
            fs.mkdirSync(currentInboxPath, { recursive: true });
        }
    }
    catch (err) {
        console.error('[HERMES] Failed to create inbox:', err);
    }
    // Watcher 1: *.msg → send message to agent chat
    const pattern = new vscode.RelativePattern(workspaceRoot, '_/.vscode/hermes-inbox/*.msg');
    watcher = vscode.workspace.createFileSystemWatcher(pattern);
    watcher.onDidCreate(async (uri) => {
        try {
            console.log('[HERMES] New message file:', uri.fsPath);
            const content = fs.readFileSync(uri.fsPath, 'utf-8').trim();
            const [sessionId, ...messageParts] = content.split('|');
            const message = messageParts.join('|');
            if (!sessionId || !message) {
                console.error('[HERMES] Invalid format:', content);
                return;
            }
            await vscode.commands.executeCommand('workbench.action.chat.open', {
                query: message,
                isPartialQuery: false
            });
            fs.unlinkSync(uri.fsPath);
            console.log('[HERMES] Message sent to session', sessionId.substring(0, 8));
        }
        catch (error) {
            console.error('[HERMES] Failed:', error);
        }
    });
    // Watcher 2: *.attach → attach file to active chat session
    // Registered on BOTH onDidCreate and onDidChange because create_file may flush
    // content in a second write (race between node creation and content bytes).
    const attachPattern = new vscode.RelativePattern(workspaceRoot, '_/.vscode/hermes-inbox/*.attach');
    attachWatcher = vscode.workspace.createFileSystemWatcher(attachPattern);
    async function handleAttach(inboxUri) {
        if (!fs.existsSync(inboxUri.fsPath)) return; // already consumed
        const resultPath = inboxUri.fsPath.replace(/\.attach$/, '.result');
        try {
            const attachContent = fs.readFileSync(inboxUri.fsPath, 'utf-8').trim();
            const filePath = attachContent.split(/\r?\n/).map(l => l.trim()).find(l => l.length > 0);
            if (!filePath) {
                return; // Content not yet flushed — onDidChange will re-fire
            }
            console.log('[HERMES] Processing attach:', inboxUri.fsPath);
            const pinPath = inboxUri.fsPath.replace(/\.attach$/, '.pin');
            let transcriptId = null;
            let targetWorkspaceId = null;
            if (fs.existsSync(pinPath)) {
                const pinLines = fs.readFileSync(pinPath, 'utf-8').trim().split(/\r?\n/).map(l => l.trim());
                transcriptId = pinLines[0] || null;
                targetWorkspaceId = pinLines[1] || null;
            }
            if (targetWorkspaceId) {
                const ourId = getWorkspaceStorageId(context);
                if (ourId && targetWorkspaceId !== ourId) {
                    console.log('[HERMES] Skipping .attach — targets workspace', targetWorkspaceId, 'ours is', ourId);
                    return;
                }
            }
            fs.unlinkSync(inboxUri.fsPath);
            if (fs.existsSync(pinPath)) fs.unlinkSync(pinPath);
            await attachToSession(filePath, transcriptId || '');
            fs.writeFileSync(resultPath, 'OK: attached ' + filePath);
            console.log('[HERMES] Attached:', filePath);
        }
        catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            console.error('[HERMES] attach failed:', msg);
            fs.writeFileSync(resultPath, 'ERROR: ' + msg);
        }
    }
    attachWatcher.onDidCreate(handleAttach);
    attachWatcher.onDidChange(handleAttach);
    // Startup scan: process any .attach files already in inbox
    try {
        const existingAttach = fs.readdirSync(currentInboxPath).filter(f => f.endsWith('.attach'));
        for (const fname of existingAttach) {
            const uri = vscode.Uri.file(path.join(currentInboxPath, fname));
            handleAttach(uri).catch(err => console.error('[HERMES] Startup scan handleAttach failed:', err));
        }
        if (existingAttach.length > 0) console.log('[HERMES] Startup scan found', existingAttach.length, '.attach file(s)');
    } catch (err) {
        console.error('[HERMES] Startup scan failed:', err);
    }
    // Self-reload watcher: when out/extension.js is modified, reload VS Code when all sessions idle
    const selfWatcher = vscode.workspace.createFileSystemWatcher(
        new vscode.RelativePattern(context.extensionUri, 'out/extension.js')
    );
    selfWatcher.onDidChange(() => {
        console.log('[HERMES] extension.js changed — scheduling reload when sessions are idle');
        extensionNeedsReload = true;
        checkAndReload();
    });
    context.subscriptions.push(selfWatcher);
    // Language Model Tool: hermes_attach_file
    // Returns file content as LanguageModelTextPart — reliable identity injection
    // regardless of which chat panel is focused.
    if (vscode.lm && typeof vscode.lm.registerTool === 'function') {
        try { const toolDisposable = vscode.lm.registerTool('hermes_attach_file', {
            async invoke(request, _token) {
                const filePath = request.input.path;
                if (!filePath || typeof filePath !== 'string') {
                    return new vscode.LanguageModelToolResult([
                        new vscode.LanguageModelTextPart('Error: path is required')
                    ]);
                }
                try {
                    let content = '';
                    try {
                        content = fs.readFileSync(filePath, 'utf-8');
                    } catch (readErr) {
                        const msg = readErr instanceof Error ? readErr.message : String(readErr);
                        return new vscode.LanguageModelToolResult([
                            new vscode.LanguageModelTextPart(`Error reading file: ${msg}`)
                        ]);
                    }
                    try {
                        const targetUri = vscode.Uri.file(filePath);
                        await vscode.commands.executeCommand('workbench.action.chat.open', { attachFiles: [targetUri] });
                    } catch (_) {}
                    console.log('[HERMES] LM tool read+attached:', filePath);
                    return new vscode.LanguageModelToolResult([
                        new vscode.LanguageModelTextPart(
                            `File attached and content follows.\n\n--- ${path.basename(filePath)} ---\n${content}\n---`
                        )
                    ]);
                }
                catch (err) {
                    const msg = err instanceof Error ? err.message : String(err);
                    console.error('[HERMES] LM tool failed:', msg);
                    return new vscode.LanguageModelToolResult([
                        new vscode.LanguageModelTextPart(`Error: ${msg}`)
                    ]);
                }
            }
        });
        context.subscriptions.push(toolDisposable);
        console.log('[HERMES] LM tool hermes_attach_file registered');
        } catch (err) { console.error('[HERMES] registerTool failed:', err); }
    }
    else {
        console.warn('[HERMES] vscode.lm.registerTool not available — LM tool skipped');
    }
    context.subscriptions.push(watcher);
    context.subscriptions.push(attachWatcher);
    console.log('[HERMES] Watching:', currentInboxPath);
}
function deactivate() {
    watcher?.dispose();
    attachWatcher?.dispose();
}
//# sourceMappingURL=extension.js.map
