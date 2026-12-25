'use strict';

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { FilePathLinkProvider } from '../../src/FilePathLinkProvider';
import { activateExtension, closeAllEditors, waitFor } from './helpers';

// Tests the links of the activated extension, through VS Code's link API.
describe('FilePathLinkProvider', () => {

    let tempFolder: string;
    let target: string;
    let logDocument: vscode.TextDocument;

    beforeAll(async () => {
        tempFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'logfile-highlighter-links-'));
        target = path.join(tempFolder, 'src', 'app.ts');
        fs.mkdirSync(path.dirname(target));
        fs.writeFileSync(target, Array.from({ length: 80 }, (_, i) => `// line ${i + 1}`).join('\n'));

        fs.mkdirSync(path.join(tempFolder, 'my app'));
        fs.writeFileSync(path.join(tempFolder, 'my app', 'a & b (1).ts'), '');

        const logFile = path.join(tempFolder, 'run.log');
        fs.writeFileSync(logFile, [
            `2026-11-20 10:00:00 ERROR Failed at ${target}:42`,
            `2026-11-20 10:00:01 ERROR Failed at ${target}:42:7`,
            '2026-11-20 10:00:02 ERROR Failed at src/app.ts:12',
            '2026-11-20 10:00:03 ERROR Failed at src/app.ts(30,5): error CS1002',
            `2026-11-20 10:00:04 INFO  See ${fileUri('L20')}`,
            '2026-11-20 10:00:05 INFO  Missing src/missing.ts:3',
            '2026-11-20 10:00:06 INFO  Bare name app.ts:3',
            '2026-11-20 10:00:07 WRN   Unable to process file at \\\\abc-01\\abcd\\ef\\ghi\\12345\\input.txt for daily job.',
            '2026-11-20 10:00:08 ERROR Failed at \\\\abc-01\\data$\\app.ts:12',
            '2026-11-20 10:00:09 ERROR Failed at "my app/a & b (1).ts:12"',
        ].join('\n') + '\n');
        logDocument = await vscode.workspace.openTextDocument(vscode.Uri.file(logFile));

        // The link provider is registered when the extension is activated, which opening the log only starts
        await activateExtension();
    });

    afterAll(async () => {
        await closeAllEditors();
        try {
            fs.rmSync(tempFolder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
        } catch (error) {
            console.log(`Could not delete the temporary folder ${tempFolder}: ${error.message}`);
        }
    });

    /** The links on each line of the log, as "text -> target". */
    async function linksByLine(): Promise<Map<number, string[]>> {
        const links = await vscode.commands.executeCommand<vscode.DocumentLink[]>('vscode.executeLinkProvider', logDocument.uri);
        const result = new Map<number, string[]>();
        for (const link of links) {
            const line = link.range.start.line + 1;
            const description = `${logDocument.getText(link.range)} -> ${link.target?.toString(true)}`;
            result.set(line, [...(result.get(line) ?? []), description]);
        }
        return result;
    }

    function fileUri(fragment = ''): string {
        return vscode.Uri.file(target).with({ fragment }).toString(true);
    }

    it('links paths to the line and column after them.', async () => {
        const links = await linksByLine();

        expect(links.get(1)).toEqual([`${target}:42 -> ${fileUri('L42')}`]);
        expect(links.get(2)).toEqual([`${target}:42:7 -> ${fileUri('L42,7')}`]);
        expect(links.get(3)).toEqual([`src/app.ts:12 -> ${fileUri('L12')}`]);
        expect(links.get(4)).toEqual([`src/app.ts(30,5) -> ${fileUri('L30,5')}`]);
    });

    it('links paths with spaces in quotes.', async () => {
        const links = await linksByLine();

        const uri = vscode.Uri.file(path.join(tempFolder, 'my app', 'a & b (1).ts')).with({ fragment: 'L12' });
        expect(links.get(10)).toEqual([`my app/a & b (1).ts:12 -> ${uri.toString(true)}`]);
    });

    it('keeps the link of a file URL, with its line number.', async () => {
        const links = await linksByLine();

        expect(links.get(5)).toEqual([`${fileUri('L20')} -> ${fileUri('L20')}`]);
    });

    it('does not link files that do not exist, or file names without a folder.', async () => {
        const links = await linksByLine();

        expect(links.get(6)).toBeUndefined();
        expect(links.get(7)).toBeUndefined();
    });

    it('links network paths to an explanation if VS Code is not allowed to access the server (#950).', async () => {
        if (process.platform !== 'win32') {
            pending('Network paths only exist on Windows.');
        }

        const links = await linksByLine();

        expect(links.get(8)).toEqual(['\\\\abc-01\\abcd\\ef\\ghi\\12345\\input.txt -> command:logFileHighlighter.explainBlockedHost?["abc-01"]']);
        expect(links.get(9)).toEqual(['\\\\abc-01\\data$\\app.ts:12 -> command:logFileHighlighter.explainBlockedHost?["abc-01"]']);
    });

    it('registers the command of the links to blocked network paths (#950).', async () => {
        expect(await vscode.commands.getCommands()).toContain('logFileHighlighter.explainBlockedHost');
    });

    it('explains how to allow a server, and opens the setting for it (#950).', async () => {
        // Called directly, since the message of the activated extension can't be replaced from a test, and pressing
        // its button could press the button of another message instead, such as one that restarts VS Code.
        await closeAllEditors();
        const showMessage = spyOn(vscode.window, 'showWarningMessage') as jasmine.Spy;
        showMessage.and.resolveTo('Open Settings');

        await FilePathLinkProvider.explainBlockedHost('abc-01');

        expect(showMessage.calls.count()).toBe(1);
        expect(showMessage.calls.argsFor(0)[0]).toContain("'abc-01'");
        await waitFor(() => vscode.window.tabGroups.activeTabGroup.activeTab?.label === 'Settings', 'the settings to open');
    });

    it('opens the file at the line and column of the link.', async () => {
        // Arrange
        await closeAllEditors();
        const logEditor = await vscode.window.showTextDocument(logDocument);
        const line = 3; // src/app.ts(30,5)
        logEditor.selection = new vscode.Selection(line, 40, line, 40);
        // Compared as URIs, since the path of the opened file can have another case of drive letter on Windows
        const targetUri = vscode.Uri.file(target).toString();
        const isTargetOpen = () => vscode.window.activeTextEditor?.document.uri.toString() === targetUri;

        // Act: the editor finds its links a moment after it's opened, so try until the link is there
        for (let attempt = 0; attempt < 20 && !isTargetOpen(); attempt++) {
            await vscode.commands.executeCommand('editor.action.openLink');
            await new Promise((resolve) => setTimeout(resolve, 200));
        }

        // Assert
        await waitFor(() => isTargetOpen() && vscode.window.activeTextEditor.selection.active.line === 29,
            'the file to open at line 30');
        expect(vscode.window.activeTextEditor.selection.active.character).toBe(4);
    }, 15000); // Longer than the tries and the wait above, so that a failure is reported for this test, not the next one

    it('has no links when the setting is turned off.', async () => {
        const config = vscode.workspace.getConfiguration('logFileHighlighter');
        await config.update('enableFileLinks', false);
        try {
            const links = await linksByLine();

            // Only VS Code's own link of the file URL is left
            expect(Array.from(links.keys())).toEqual([5]);
        } finally {
            await config.update('enableFileLinks', undefined);
        }
    });
});
