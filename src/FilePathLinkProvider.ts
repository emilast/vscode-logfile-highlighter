'use strict';

import * as vscode from 'vscode';
import { Constants } from './Constants';
import { FilePathMatch, findFilePaths, isAbsolutePath } from './FilePathParser';

/** What's known about a file: it exists, it doesn't, or VS Code isn't allowed to access its server. */
type FileStatus = 'file' | 'missing' | 'blocked';

/** The file that a path in a log refers to. */
interface ResolvedPath {
    uri: vscode.Uri;
    /** Whether VS Code isn't allowed to access the file's server, so that it's unknown if the file exists. */
    isBlocked: boolean;
}

/**
 * Makes file paths in log files clickable, e.g. `D:\src\app\Program.cs:42` or `src/app.ts(12,5)`, so that
 * they open the file at that line (#502). Only paths to files that exist get a link, except network paths that
 * VS Code isn't allowed to look up (#950). Relative paths are looked up next to the log file and in the
 * workspace folders.
 */
export class FilePathLinkProvider implements vscode.DocumentLinkProvider, vscode.Disposable {

    /** How long to wait for a file to be found, e.g. on a slow network share, before skipping it. */
    private static readonly StatTimeoutMs = 2000;

    /** At most this many different paths are looked up per document, to keep huge logs fast. */
    private static readonly MaxPathsPerDocument = 1000;

    /** The command that links to files on blocked servers run. Internal, so it's not in package.json. */
    private static readonly ExplainBlockedHostCommand = 'logFileHighlighter.explainBlockedHost';

    private _registration: vscode.Disposable;

    constructor() {
        this._registration = vscode.Disposable.from(
            vscode.languages.registerDocumentLinkProvider({ language: Constants.LogLanguageId }, this),
            vscode.commands.registerCommand(FilePathLinkProvider.ExplainBlockedHostCommand, FilePathLinkProvider.explainBlockedHost));
    }

    public dispose() {
        this._registration.dispose();
    }

    public async provideDocumentLinks(document: vscode.TextDocument, token: vscode.CancellationToken): Promise<vscode.DocumentLink[]> {
        if (!vscode.workspace.getConfiguration('logFileHighlighter').get<boolean>('enableFileLinks', true)) {
            return [];
        }

        const matches = findFilePaths(document.getText());
        if (matches.length === 0) {
            return [];
        }

        // Look up each path once, even if it occurs on many lines
        const resolved = new Map<string, Promise<ResolvedPath | undefined>>();
        for (const match of matches) {
            if (!resolved.has(match.path) && resolved.size < FilePathLinkProvider.MaxPathsPerDocument) {
                resolved.set(match.path, this.resolve(match.path, document));
            }
        }

        const links: vscode.DocumentLink[] = [];
        for (const match of matches) {
            if (token.isCancellationRequested) {
                return [];
            }
            const target = await resolved.get(match.path);
            if (target) {
                const range = new vscode.Range(document.positionAt(match.index), document.positionAt(match.index + match.length));
                links.push(target.isBlocked
                    ? FilePathLinkProvider.createBlockedLink(range, target.uri.authority)
                    : new vscode.DocumentLink(range, FilePathLinkProvider.withPosition(target.uri, match)));
            }
        }
        return links;
    }

    /** The file that a path refers to, or undefined if there's no such file. */
    private async resolve(path: string, document: vscode.TextDocument): Promise<ResolvedPath | undefined> {
        for (const uri of FilePathLinkProvider.candidates(path, document)) {
            const status = await FilePathLinkProvider.getStatus(uri);
            if (status !== 'missing') {
                return { uri, isBlocked: status === 'blocked' };
            }
        }
        return undefined;
    }

    /** The files that a path may refer to, in the order they're tried. */
    private static candidates(path: string, document: vscode.TextDocument): vscode.Uri[] {
        const documentUri = document.uri;
        const isLocal = documentUri.scheme === 'file' || documentUri.scheme === 'untitled';

        if (isAbsolutePath(path)) {
            // In a remote window (WSL, SSH, containers), paths in the log refer to the remote machine
            if (!isLocal && path.startsWith('/')) {
                return [documentUri.with({ path, query: '', fragment: '' })];
            }
            return [vscode.Uri.file(path)];
        }

        const segments = path.split(/[\\/]/);
        const folders: vscode.Uri[] = [];
        if (documentUri.scheme !== 'untitled') {
            folders.push(vscode.Uri.joinPath(documentUri, '..'));
        }
        for (const folder of vscode.workspace.workspaceFolders ?? []) {
            folders.push(folder.uri);
        }
        return folders.map((folder) => vscode.Uri.joinPath(folder, ...segments));
    }

    private static async getStatus(uri: vscode.Uri): Promise<FileStatus> {
        let timer: NodeJS.Timeout | undefined;
        const timeout = new Promise<FileStatus>((resolve) => {
            timer = setTimeout(() => resolve('missing'), FilePathLinkProvider.StatTimeoutMs);
        });
        const stat = Promise.resolve(vscode.workspace.fs.stat(uri)).then(
            (s): FileStatus => (s.type & vscode.FileType.File) !== 0 ? 'file' : 'missing',
            (error): FileStatus => FilePathLinkProvider.isBlockedHostError(error) ? 'blocked' : 'missing');
        try {
            return await Promise.race([stat, timeout]);
        } finally {
            clearTimeout(timer);
        }
    }

    /**
     * Whether VS Code refused to look up a file since it's on a network server that isn't in the setting
     * security.allowedUNCHosts. The error has no code of its own, but its message names the setting. Don't work
     * around the refusal: connecting to a server that a log happens to mention can send it the user's credentials.
     */
    private static isBlockedHostError(error: unknown): boolean {
        return error instanceof Error && error.message.includes('security.allowedUNCHosts');
    }

    /** A link that explains how to allow the server, instead of opening a file that VS Code would refuse to open. */
    private static createBlockedLink(range: vscode.Range, host: string): vscode.DocumentLink {
        const args = encodeURIComponent(JSON.stringify([host]));
        const link = new vscode.DocumentLink(range, vscode.Uri.parse(`command:${FilePathLinkProvider.ExplainBlockedHostCommand}?${args}`));
        link.tooltip = `VS Code isn't allowed to open files on '${host}'. Show how to allow it`;
        return link;
    }

    /**
     * Tells the user how to allow a server. It doesn't offer to add the server to the setting, since the name
     * comes from the log, and trusting a server should be the user's own decision.
     */
    private static async explainBlockedHost(host: string): Promise<void> {
        const openSettings = 'Open Settings';
        const choice = await vscode.window.showWarningMessage(
            `VS Code isn't allowed to open files on '${host}'. If you trust this server, add it to the setting security.allowedUNCHosts and restart VS Code.`,
            openSettings);
        if (choice === openSettings) {
            await vscode.commands.executeCommand('workbench.action.openSettings', '@id:security.allowedUNCHosts');
        }
    }

    /** Adds the line and column to the link, which VS Code moves the cursor to when it opens the file. */
    private static withPosition(uri: vscode.Uri, match: FilePathMatch): vscode.Uri {
        if (match.line === undefined) {
            return uri;
        }
        return uri.with({ fragment: match.column !== undefined ? `L${match.line},${match.column}` : `L${match.line}` });
    }
}
