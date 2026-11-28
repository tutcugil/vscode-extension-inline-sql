import * as assert from 'assert';
import { createVscodeStub, loadWithVscode, Disposable, Position, VscodeStub } from '../helpers/vscodeStub';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// Compiled tests live in out/test/suite; the manifest is at the repository root.
const manifest = JSON.parse(readFileSync(join(__dirname, '../../../package.json'), 'utf8'));
const contributedCommands: string[] = manifest.contributes.commands.map((c: { command: string }) => c.command);

type Module = typeof import('../../src/extension');
type Context = Parameters<Module['activate']>[0];

const LANGUAGES = ['typescript', 'javascript', 'typescriptreact', 'javascriptreact', 'python', 'java', 'csharp'];
const settle = async () => { for (let i = 0; i < 5; i++) { await new Promise(resolve => setImmediate(resolve)); } };

describe('Extension activation', () => {
  let host: VscodeStub;
  let extension: Module;
  let subscriptions: Disposable[];

  beforeEach(() => {
    host = createVscodeStub();
    extension = loadWithVscode<Module>(host.vscode, 'extension');
    subscriptions = [];
  });
  afterEach(() => { subscriptions.forEach(s => s.dispose()); });
  const activate = () => extension.activate({ subscriptions } as unknown as Context);

  it('registers every command contributed in package.json', () => {
    activate();
    assert.deepStrictEqual([...host.commands.keys()].sort(), [...contributedCommands].sort());
    assert.deepStrictEqual([...host.commands.keys()].sort(), ['inlineSql.formatAllSql', 'inlineSql.formatSql', 'inlineSql.refreshSchema']);
  });

  it('registers one completion provider for all supported languages with "." and space triggers', () => {
    activate();
    assert.strictEqual(host.completionProviders.length, 1);
    const [registration] = host.completionProviders;
    assert.deepStrictEqual(registration.selector.map(s => s.language), LANGUAGES);
    assert.deepStrictEqual(registration.triggers, ['.', ' ']);
  });

  it('creates highlighting and diagnostics for the active editor on activation', () => {
    const editor = host.open('const q = "SELECT id, FROM users";');
    activate();
    assert.ok([...editor.decorations.values()].some(ranges => ranges.length > 0));
    assert.strictEqual(host.diagnosticsFor(editor.document)?.length, 1);
  });

  it('tracks every disposable and releases all listeners, commands and providers on deactivation', () => {
    activate();
    assert.strictEqual(subscriptions.length, 8);
    assert.ok(host.listenerCount() > 0);
    subscriptions.forEach(s => s.dispose());
    subscriptions = [];
    assert.strictEqual(host.listenerCount(), 0);
    assert.strictEqual(host.commands.size, 0);
    assert.strictEqual(host.completionProviders.length, 0);
    assert.ok(host.decorationTypes.every(type => type.disposed));
    assert.strictEqual(host.collection.disposed, true);
    assert.doesNotThrow(() => extension.deactivate());
  });

  it('does not touch the database on activation without an active connection', async () => {
    activate();
    await settle();
    assert.deepStrictEqual(host.messages, { error: [], warning: [], info: [] });
  });

  it('fetches the schema on activation when a connection is configured', async () => {
    host.settings.connections = [{ name: 'main', driver: 'postgres', host: 'localhost', database: 'app' }];
    host.settings.activeConnection = 'main';
    activate();
    await settle();
    // No driver is installed in the (empty) test workspace, which proves a fetch was attempted.
    assert.strictEqual(host.messages.error.length, 1);
    assert.match(host.messages.error[0], /Failed to fetch schema/);
  });

  it('does not fetch the schema on activation in an untrusted workspace', async () => {
    host.settings.connections = [{ name: 'main', driver: 'postgres', host: 'localhost', database: 'app' }];
    host.settings.activeConnection = 'main';
    host.vscode.workspace.isTrusted = false;
    activate();
    await settle();
    await host.commands.get('inlineSql.refreshSchema')!();
    assert.deepStrictEqual(host.messages.error, []);
  });

  it('inlineSql.formatSql formats the SQL string under the cursor', async () => {
    const editor = host.open('const a = "select id from users"; const b = "select 1 from dual";');
    editor.selection.active = new Position(0, 15);
    activate();
    host.commands.get('inlineSql.formatSql')!();
    await settle();
    assert.strictEqual(editor.document.text, 'const a = "SELECT\\n    id\\nFROM\\n    users"; const b = "select 1 from dual";');
  });

  it('inlineSql.formatAllSql formats every SQL string and reports the count', async () => {
    const editor = host.open('const a = "select id from users"; const b = "select 1 from dual";');
    activate();
    host.commands.get('inlineSql.formatAllSql')!();
    await settle();
    assert.strictEqual(editor.document.text, 'const a = "SELECT\\n    id\\nFROM\\n    users"; const b = "SELECT\\n    1\\nFROM\\n    dual";');
    assert.deepStrictEqual(host.messages.info, ['Inline SQL: Formatted 2 SQL region(s).']);
  });

  it('format commands do not throw without an active editor', async () => {
    activate();
    host.commands.get('inlineSql.formatSql')!();
    host.commands.get('inlineSql.formatAllSql')!();
    await settle();
    assert.deepStrictEqual(host.messages.warning, ['Inline SQL: No active editor.']);
  });
});

describe('Extension manifest', () => {
  const properties = manifest.contributes.configuration.properties;

  it('ships a PNG icon within the Marketplace limit of 1024x1024 pixels', () => {
    const png = readFileSync(join(__dirname, '../../..', manifest.icon));
    assert.strictEqual(png.toString('ascii', 1, 4), 'PNG');
    const [width, height] = [png.readUInt32BE(16), png.readUInt32BE(20)];
    assert.ok(width <= 1024 && height <= 1024, `icon is ${width}x${height}`);
    assert.ok(manifest.files.includes(manifest.icon));
  });

  it('activates for exactly the supported languages', () => {
    assert.deepStrictEqual([...manifest.activationEvents].sort(), LANGUAGES.map(l => `onLanguage:${l}`).sort());
    assert.deepStrictEqual([...properties['inlineSql.languages'].default].sort(), [...LANGUAGES].sort());
  });

  it('declares defaults that match the fallbacks used in code', () => {
    assert.strictEqual(properties['inlineSql.detection.minKeywords'].default, 2);
    assert.strictEqual(properties['inlineSql.validation.enabled'].default, true);
    assert.strictEqual(properties['inlineSql.validation.dialect'].default, 'auto');
    assert.deepStrictEqual(properties['inlineSql.validation.dialect'].enum, ['auto', 'mysql', 'postgresql', 'transactsql', 'sqlite']);
    assert.strictEqual(properties['inlineSql.formatting.indent'].default, 4);
    assert.strictEqual(properties['inlineSql.formatting.uppercase'].default, true);
    assert.strictEqual(properties['inlineSql.formatting.dialect'].default, 'sql');
    assert.strictEqual(properties['inlineSql.schemaCacheTTL'].default, 300);
    assert.strictEqual(properties['inlineSql.activeConnection'].default, '');
    assert.deepStrictEqual(properties['inlineSql.connections'].default, []);
  });

  it('keeps database settings out of untrusted workspaces and workspace-level settings', () => {
    const trust = manifest.capabilities.untrustedWorkspaces;
    assert.strictEqual(trust.supported, 'limited');
    assert.deepStrictEqual(trust.restrictedConfigurations, ['inlineSql.connections', 'inlineSql.activeConnection']);
    assert.strictEqual(properties['inlineSql.connections'].scope, 'machine');
    const connection = properties['inlineSql.connections'].items.properties;
    assert.deepStrictEqual(connection.driver.enum, ['postgres', 'mysql', 'mssql']);
    assert.ok(connection.password.markdownDeprecationMessage.includes('passwordEnv'));
  });

  it('ships only the bundled entry point and does not bundle database drivers', () => {
    assert.strictEqual(manifest.main, './dist/extension.js');
    assert.ok(manifest.files.includes('dist/extension.js'));
    for (const driver of ['pg', 'mysql2', 'mssql']) {
      assert.ok(!(driver in manifest.dependencies), `${driver} must be loaded from the workspace`);
    }
  });
});
