import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

let watcher: vscode.FileSystemWatcher | undefined;
let attachWatcher: vscode.FileSystemWatcher | undefined;

// Map of transcriptPath -> { filePath, transcriptId, lastEventType }
const pinnedAttachments = new Map<string, { filePath: string; transcriptId: string; lastEventType: string }>();

// Extract the workspace storage ID from context.storageUri
function getWorkspaceStorageId(context: vscode.ExtensionContext): string | null {
    if (!context.storageUri) return null;
    const p = context.storageUri.fsPath.replace(/\\/g, '/');
    const parts = p.split('/');
    const idx = parts.indexOf('workspaceStorage');
    return idx >= 0 ? parts[idx + 1] : null;
}

// Find an open editor tab whose input URI contains the session ID
function findTabForSession(sessionId: string): { group: vscode.TabGroup; tab: vscode.Tab; uri: vscode.Uri } | null {
    for (const group of vscode.window.tabGroups.all) {
        for (const tab of group.tabs) {
            const input = tab.input as any;
            if (input && typeof input === 'object') {
                const uri: vscode.Uri | undefined = input.uri || input.resource;
                if (uri && uri.toString().toLowerCase().includes(sessionId.toLowerCase())) {
                    return { group, tab, uri };
                }
            }
        }
    }
    return null;
}

// Save current active tab state for later restoration
function getCurrentTabState(): { groupIdx: number; uri: vscode.Uri | null } {
    const allGroups = vscode.window.tabGroups.all;
    const activeGroup = vscode.window.tabGroups.activeTabGroup;
    const groupIdx = allGroups.indexOf(activeGroup);
    const activeTab = activeGroup?.activeTab;
    const input = activeTab?.input as any;
    const uri: vscode.Uri | null = (input && typeof input === 'object') ? (input.uri || input.resource || null) : null;
    return { groupIdx, uri };
}

// Attach a file to the correct chat session, managing focus around it
async function attachToSession(filePath: string, sessionId: string): Promise<void> {
    const targetUri = vscode.Uri.file(filePath);
    const sessionTab = findTabForSession(sessionId);
    if (sessionTab) {
        const prevState = getCurrentTabState();
        try {
            await vscode.commands.executeCommand('vscode.open', sessionTab.uri);
        } catch (_) { /* ignore if vscode.open doesn't work for this tab type */ }
        await vscode.commands.executeCommand('workbench.action.chat.open', { attachFiles: [targetUri] });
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

export function activate(context: vscode.ExtensionContext) {
    console.log('[HERMES] Activated v0.2.0');

    const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!workspaceRoot) return;

    const inboxPath = path.join(workspaceRoot, '_', '.vscode', 'hermes-inbox');
    
    try {
        if (!fs.existsSync(inboxPath)) {
            fs.mkdirSync(inboxPath, { recursive: true });
        }
    } catch (err) {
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

            // Use isPartialQuery=false which internally calls acceptInput()
            // This should work when agent is IDLE (send button exists)
            await vscode.commands.executeCommand('workbench.action.chat.open', {
                query: message,
                isPartialQuery: false  // setInput + acceptInput
            });

            fs.unlinkSync(uri.fsPath);
            console.log('[HERMES] Message sent to session', sessionId.substring(0, 8));

        } catch (error) {
            console.error('[HERMES] Failed:', error);
        }
    });

    // Watcher 2: *.attach → attach file to active chat session
    // File format: one absolute path per line (first non-empty line used)
    const attachPattern = new vscode.RelativePattern(workspaceRoot, '_/.vscode/hermes-inbox/*.attach');
    attachWatcher = vscode.workspace.createFileSystemWatcher(attachPattern);

    attachWatcher.onDidCreate(async (inboxUri) => {
        const resultPath = inboxUri.fsPath.replace(/\.attach$/, '.result');
        try {
            console.log('[HERMES] New attach file:', inboxUri.fsPath);
            const attachContent = fs.readFileSync(inboxUri.fsPath, 'utf-8').trim();
            const filePath = attachContent.split(/\r?\n/).map(l => l.trim()).find(l => l.length > 0);
            if (!filePath) {
                console.error('[HERMES] attach: empty file');
                fs.writeFileSync(resultPath, 'ERROR: empty file');
                return;
            }
            // Check for a companion .pin BEFORE processing
            // .pin format: line1=transcriptId, line2=workspaceStorageId (optional)
            const pinPath = inboxUri.fsPath.replace(/\.attach$/, '.pin');
            let transcriptId: string | null = null;
            let targetWorkspaceId: string | null = null;
            if (fs.existsSync(pinPath)) {
                const pinLines = fs.readFileSync(pinPath, 'utf-8').trim().split(/\r?\n/).map(l => l.trim());
                transcriptId = pinLines[0] || null;
                targetWorkspaceId = pinLines[1] || null;
            }
            // If the .pin specifies a target workspace and it's not ours, skip
            if (targetWorkspaceId) {
                const ourId = getWorkspaceStorageId(context);
                if (ourId && targetWorkspaceId !== ourId) {
                    console.log('[HERMES] Skipping .attach — targets workspace', targetWorkspaceId, 'ours is', ourId);
                    return; // Leave the file for the correct window's hermes
                }
            }
            // We own this .attach — attach the file
            await attachToSession(filePath, transcriptId || '');
            fs.unlinkSync(inboxUri.fsPath);
            fs.writeFileSync(resultPath, 'OK: attached ' + filePath);
            console.log('[HERMES] Attached:', filePath);
            // If we have a transcriptId, set up auto-reattach
            if (transcriptId) {
                try {
                    setupPinnedReattach(context, transcriptId, filePath);
                    if (fs.existsSync(pinPath)) fs.unlinkSync(pinPath);
                    fs.writeFileSync(resultPath, 'OK: attached+pinned ' + filePath);
                    console.log('[HERMES] Pinned reattach for transcript:', transcriptId.substring(0, 8));
                } catch (pinErr) {
                    console.error('[HERMES] Failed to set up pinned reattach:', pinErr);
                }
            }
        } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            console.error('[HERMES] attach failed:', msg);
            fs.writeFileSync(resultPath, 'ERROR: ' + msg);
        }
    });

    // Language Model Tool: hermes_attach_file
    // Agents can call this tool directly to attach a file to their chat session.
    if (vscode.lm && typeof (vscode.lm as any).registerTool === 'function') {
        try {
        const toolDisposable = (vscode.lm as any).registerTool('hermes_attach_file', {
            async invoke(request: { input: { path: string } }, _token: vscode.CancellationToken) {
                const filePath = request.input.path;
                if (!filePath || typeof filePath !== 'string') {
                    return new vscode.LanguageModelToolResult([
                        new vscode.LanguageModelTextPart('Error: path is required')
                    ]);
                }
                try {
                    const targetUri = vscode.Uri.file(filePath);
                    await vscode.commands.executeCommand('workbench.action.chat.attachFile', targetUri);
                    console.log('[HERMES] LM tool attached:', filePath);
                    return new vscode.LanguageModelToolResult([
                        new vscode.LanguageModelTextPart(`Attached: ${filePath}`)
                    ]);
                } catch (err) {
                    const msg = err instanceof Error ? err.message : String(err);
                    console.error('[HERMES] LM tool attach failed:', msg);
                    return new vscode.LanguageModelToolResult([
                        new vscode.LanguageModelTextPart(`Error attaching file: ${msg}`)
                    ]);
                }
            }
        });
        context.subscriptions.push(toolDisposable);
        console.log('[HERMES] LM tool hermes_attach_file registered');
        } catch (err) { console.error('[HERMES] registerTool failed:', err); }
    } else {
        console.warn('[HERMES] vscode.lm.registerTool not available — LM tool skipped');
    }

    context.subscriptions.push(watcher);
    context.subscriptions.push(attachWatcher);
    console.log('[HERMES] Watching:', inboxPath);
}

// Set up a file watcher on the transcript that re-attaches filePath after every turn_end.
// The snapshot is taken BEFORE acceptInput() clears attachments, so the torch just needs
// to be in the model at the moment the user hits Send — human typing time >> watcher latency.
function setupPinnedReattach(context: vscode.ExtensionContext, transcriptId: string, filePath: string) {
    const transcriptPath = getTranscriptPath(transcriptId);
    if (!transcriptPath) {
        console.error('[HERMES] Cannot derive transcript path for:', transcriptId);
        return;
    }
    if (pinnedAttachments.has(transcriptPath)) {
        console.log('[HERMES] Already watching transcript:', transcriptId.substring(0, 8));
        return;
    }
    const state = { filePath, transcriptId, lastEventType: '' };
    pinnedAttachments.set(transcriptPath, state);

    const transcriptWatcher = vscode.workspace.createFileSystemWatcher(
        new vscode.RelativePattern(
            vscode.Uri.file(path.dirname(transcriptPath)),
            path.basename(transcriptPath)
        )
    );
    transcriptWatcher.onDidChange(async () => {
        try {
            const fd = fs.openSync(transcriptPath, 'r');
            const stat = fs.fstatSync(fd);
            const chunkSize = Math.min(2048, stat.size);
            const buf = Buffer.alloc(chunkSize);
            fs.readSync(fd, buf, 0, chunkSize, stat.size - chunkSize);
            fs.closeSync(fd);
            const lines = buf.toString('utf-8').split('\n').map(l => l.trim()).filter(l => l.length > 0);
            const lastLine = lines[lines.length - 1];
            const evt = JSON.parse(lastLine);
            const evtType: string = evt.type || '';
            if (evtType === state.lastEventType) return;
            state.lastEventType = evtType;
            if (evtType === 'assistant.turn_end') {
                await attachToSession(state.filePath, state.transcriptId);
                console.log('[HERMES] Auto-reattached after turn_end:', path.basename(state.filePath));
            }
        } catch {
            // Ignore parse errors on partial writes
        }
    });
    context.subscriptions.push(transcriptWatcher);
    console.log('[HERMES] Transcript watcher set up:', transcriptId.substring(0, 8));
}

function getTranscriptPath(transcriptId: string): string | null {
    const appData = process.env.APPDATA || os.homedir();
    const wsStorage = path.join(appData, 'Code', 'User', 'workspaceStorage');
    if (!fs.existsSync(wsStorage)) return null;
    for (const wsId of fs.readdirSync(wsStorage)) {
        const candidate = path.join(wsStorage, wsId, 'GitHub.copilot-chat', 'transcripts', `${transcriptId}.jsonl`);
        if (fs.existsSync(candidate)) return candidate;
    }
    return null;
}

export function deactivate() {
    watcher?.dispose();
    attachWatcher?.dispose();
    pinnedAttachments.clear();
}
