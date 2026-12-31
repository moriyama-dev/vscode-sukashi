import * as vscode from 'vscode';

import { Controller } from './host/controller';

let controller: Controller | undefined;

export function activate(context: vscode.ExtensionContext): Controller {
  const output = vscode.window.createOutputChannel('Sukashi', { log: true });
  const made = new Controller(context, output);
  controller = made;

  const run = (name: string, action: (uri?: vscode.Uri) => Promise<void>): vscode.Disposable =>
    vscode.commands.registerCommand(name, async (uri?: unknown) => {
      try {
        await action(uri instanceof vscode.Uri ? uri : undefined);
      } catch (err) {
        output.error(`${name}: ${(err as Error).message}`);
      }
    });

  context.subscriptions.push(
    output,
    made,
    run('sukashi.openPreview', (uri) => made.openPreview(uri)),
    run('sukashi.showOnlyThisFile', (uri) => made.showOnlyThisFile(uri)),
    run('sukashi.followSavedFiles', () => made.followSavedFiles()),
    run('sukashi.insertPartModule', () => made.insertPartModule()),
    run('sukashi.moveToNewWindow', () => made.move('newWindow')),
    run('sukashi.moveToMainWindow', () => made.move('mainWindow')),
    vscode.commands.registerCommand('sukashi.showLog', () => output.show()),
  );

  // Returned for the integration tests; nothing else depends on it.
  return made;
}

/** The editor waits for this before it closes, so the engine and the temporary meshes are gone by then. */
export async function deactivate(): Promise<void> {
  await controller?.stop();
  controller = undefined;
}
