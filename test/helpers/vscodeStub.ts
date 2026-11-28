/**
 * Minimal in-memory `vscode` module double for plain-mocha unit tests.
 *
 * Usage:
 *   const host = createVscodeStub();
 *   const { SqlDiagnosticsProvider } = loadWithVscode<typeof import('../../src/validation/sqlDiagnosticsProvider')>(
 *     host.vscode, 'validation/sqlDiagnosticsProvider');
 *
 * `loadWithVscode` loads the requested source module (and everything it imports from src/)
 * against the given stub without leaking into, or reusing, the require cache of other test files.
 */
import { createRequire } from 'node:module';
import * as path from 'node:path';

const requireModule = createRequire(__filename);
const loader = requireModule('node:module') as { _load: (name: string, ...args: unknown[]) => unknown };
const SRC_ROOT = path.resolve(__dirname, '../../src') + path.sep;

export function loadWithVscode<T>(vscode: unknown, sourceModule: string): T {
  const saved = new Map<string, NodeJS.Module>();
  for (const key of Object.keys(requireModule.cache)) {
    if (key.startsWith(SRC_ROOT)) {
      saved.set(key, requireModule.cache[key]!);
      delete requireModule.cache[key];
    }
  }
  const originalLoad = loader._load;
  loader._load = (name, ...args) => name === 'vscode' ? vscode : originalLoad(name, ...args);
  try {
    return requireModule(path.join(SRC_ROOT, sourceModule)) as T;
  } finally {
    loader._load = originalLoad;
    for (const key of Object.keys(requireModule.cache)) {
      if (key.startsWith(SRC_ROOT)) { delete requireModule.cache[key]; }
    }
    for (const [key, value] of saved) { requireModule.cache[key] = value; }
  }
}

export class Position {
  constructor(public line: number, public character: number) {}
}

export class Range {
  constructor(public start: Position, public end: Position) {}
}

export class Uri {
  constructor(public path: string, public scheme = 'file', public authority = '') {}
  get fsPath(): string { return this.path; }
  toString(): string { return `${this.scheme}://${this.authority}${this.path}`; }
  static file(filePath: string): Uri { return new Uri(filePath); }
  static joinPath(uri: Uri, ...parts: string[]): Uri {
    return new Uri(path.posix.join(uri.path, ...parts), uri.scheme, uri.authority);
  }
}

class Diagnostic {
  source?: string;
  constructor(public range: Range, public message: string, public severity: number) {}
}

class CompletionItem {
  detail?: string;
  sortText?: string;
  insertText?: unknown;
  constructor(public label: string, public kind: number) {}
}

class SnippetString {
  constructor(public value: string) {}
}

export interface Disposable { dispose(): void }

class Emitter<T> {
  private listeners = new Set<(value: T) => void>();
  readonly event = (listener: (value: T) => void): Disposable => {
    this.listeners.add(listener);
    return { dispose: () => { this.listeners.delete(listener); } };
  };
  fire(value: T): void { for (const listener of [...this.listeners]) { listener(value); } }
  get size(): number { return this.listeners.size; }
}

export class FakeDocument {
  version = 1;
  isClosed = false;
  isUntitled = false;
  readonly uri: Uri;
  constructor(public text: string, public languageId = 'typescript', filePath = '/project/src/query.ts') {
    this.uri = new Uri(filePath);
  }
  getText(): string { return this.text; }
  positionAt(offset: number): Position {
    const clamped = Math.max(0, Math.min(offset, this.text.length));
    const before = this.text.slice(0, clamped);
    const line = before.split('\n').length - 1;
    return new Position(line, clamped - (before.lastIndexOf('\n') + 1));
  }
  offsetAt(position: Position): number {
    const lines = this.text.split('\n');
    let offset = 0;
    for (let i = 0; i < position.line && i < lines.length; i++) { offset += lines[i].length + 1; }
    return Math.min(offset + position.character, this.text.length);
  }
  lineAt(line: number | Position): { text: string } {
    const index = typeof line === 'number' ? line : line.line;
    return { text: (this.text.split('\n')[index] ?? '').replace(/\r$/, '') };
  }
  /** Text covered by a range, for readable assertions. */
  textIn(range: Range): string {
    return this.text.slice(this.offsetAt(range.start), this.offsetAt(range.end));
  }
}

export interface DecorationType extends Disposable {
  id: number;
  options: { light?: Record<string, string>; dark?: Record<string, string> };
  disposed: boolean;
}

export class FakeEditor {
  selection = { active: new Position(0, 0) };
  /** Latest ranges per decoration type id. */
  readonly decorations = new Map<number, Array<{ range: Range }>>();
  setDecorationsCalls = 0;
  editCalls = 0;
  constructor(public document: FakeDocument) {}
  setDecorations(type: DecorationType, ranges: Array<{ range: Range }>): void {
    this.setDecorationsCalls++;
    this.decorations.set(type.id, ranges);
  }
  /** Applies replacements to the document like VS Code does (all ranges refer to the old text). */
  async edit(callback: (builder: { replace(range: Range, text: string): void }) => void): Promise<boolean> {
    this.editCalls++;
    const edits: Array<{ start: number; end: number; text: string }> = [];
    callback({
      replace: (range, text) => edits.push({
        start: this.document.offsetAt(range.start), end: this.document.offsetAt(range.end), text,
      }),
    });
    edits.sort((a, b) => b.start - a.start);
    for (const edit of edits) {
      this.document.text = this.document.text.slice(0, edit.start) + edit.text + this.document.text.slice(edit.end);
    }
    if (edits.length) { this.document.version++; }
    return true;
  }
  /** Texts decorated with the type whose light colour is `lightColor`, in document order. */
  decorated(types: DecorationType[], lightColor: string, bold?: boolean): string[] {
    const type = types.find(t => t.options.light?.color === lightColor &&
      (bold === undefined || (t.options.light?.fontWeight === 'bold') === bold));
    if (!type) { throw new Error(`No decoration type with colour ${lightColor}`); }
    return (this.decorations.get(type.id) ?? []).map(d => this.document.textIn(d.range));
  }
}

export interface ConfigurationChange { affectsConfiguration(section: string): boolean }

export function createVscodeStub() {
  const settings: Record<string, unknown> = {};
  const configurationScopes: unknown[] = [];
  const messages = { error: [] as string[], warning: [] as string[], info: [] as string[] };
  const decorationTypes: DecorationType[] = [];
  const diagnostics = new Map<string, Diagnostic[]>();
  const commands = new Map<string, (...args: unknown[]) => unknown>();
  const completionProviders: Array<{ selector: Array<{ language: string }>; provider: unknown; triggers: string[] }> = [];
  const events = {
    configuration: new Emitter<ConfigurationChange>(),
    textDocument: new Emitter<{ document: FakeDocument }>(),
    closeDocument: new Emitter<FakeDocument>(),
    activeEditor: new Emitter<FakeEditor | undefined>(),
    visibleEditors: new Emitter<FakeEditor[]>(),
  };
  const collection = {
    disposed: false,
    set: (uri: Uri, items: Diagnostic[]) => { diagnostics.set(uri.toString(), items); },
    delete: (uri: Uri) => { diagnostics.delete(uri.toString()); },
    clear: () => { diagnostics.clear(); },
    dispose: () => { collection.disposed = true; diagnostics.clear(); },
  };

  const vscode = {
    Position, Range, Uri, Diagnostic, CompletionItem, SnippetString,
    DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2, Hint: 3 },
    CompletionItemKind: { Keyword: 13, Function: 2, TypeParameter: 24, Struct: 21, Field: 4 },
    workspace: {
      isTrusted: true,
      workspaceFolders: [] as Array<{ uri: { scheme: string; fsPath: string } }>,
      getConfiguration: (section?: string, scope?: unknown) => {
        configurationScopes.push(scope);
        return {
          get: (key: string, fallback?: unknown) => {
            const value = settings[section === 'inlineSql' || !section ? key : `${section}.${key}`];
            return value === undefined ? fallback : value;
          },
        };
      },
      getWorkspaceFolder: (_uri: Uri): { uri: Uri } | undefined => undefined,
      fs: {
        stat: async (_uri: Uri): Promise<{ size: number }> => { throw Object.assign(new Error('Not found'), { code: 'FileNotFound' }); },
        readFile: async (_uri: Uri): Promise<Uint8Array> => { throw Object.assign(new Error('Not found'), { code: 'FileNotFound' }); },
      },
      onDidChangeConfiguration: events.configuration.event,
      onDidChangeTextDocument: events.textDocument.event,
      onDidCloseTextDocument: events.closeDocument.event,
    },
    window: {
      activeTextEditor: undefined as FakeEditor | undefined,
      visibleTextEditors: [] as FakeEditor[],
      createTextEditorDecorationType: (options: DecorationType['options']): DecorationType => {
        const type: DecorationType = { id: decorationTypes.length, options, disposed: false, dispose: () => { type.disposed = true; } };
        decorationTypes.push(type);
        return type;
      },
      onDidChangeActiveTextEditor: events.activeEditor.event,
      onDidChangeVisibleTextEditors: events.visibleEditors.event,
      showErrorMessage: (message: string) => { messages.error.push(message); },
      showWarningMessage: (message: string) => { messages.warning.push(message); },
      showInformationMessage: (message: string) => { messages.info.push(message); },
    },
    languages: {
      createDiagnosticCollection: (_name: string) => collection,
      registerCompletionItemProvider: (selector: Array<{ language: string }>, provider: unknown, ...triggers: string[]): Disposable => {
        const entry = { selector, provider, triggers };
        completionProviders.push(entry);
        return { dispose: () => { completionProviders.splice(completionProviders.indexOf(entry), 1); } };
      },
    },
    commands: {
      registerCommand: (id: string, handler: (...args: unknown[]) => unknown): Disposable => {
        commands.set(id, handler);
        return { dispose: () => { commands.delete(id); } };
      },
    },
  };

  return {
    vscode, settings, configurationScopes, messages, decorationTypes, diagnostics, commands, completionProviders, events, collection,
    /** Shows a document in a new active editor without firing change events. */
    open(text: string, languageId = 'typescript', filePath?: string): FakeEditor {
      const editor = new FakeEditor(new FakeDocument(text, languageId, filePath));
      vscode.window.activeTextEditor = editor;
      vscode.window.visibleTextEditors = [editor];
      return editor;
    },
    /** Fires onDidChangeConfiguration for the given fully-qualified setting names. */
    changeConfiguration(...changed: string[]): void {
      events.configuration.fire({
        affectsConfiguration: section => changed.some(name => name === section || name.startsWith(section + '.')),
      });
    },
    diagnosticsFor(document: FakeDocument): Diagnostic[] | undefined {
      return diagnostics.get(document.uri.toString());
    },
    listenerCount(): number {
      return events.configuration.size + events.textDocument.size + events.closeDocument.size + events.activeEditor.size + events.visibleEditors.size;
    },
  };
}

export type VscodeStub = ReturnType<typeof createVscodeStub>;

/** Replaces the global timer functions so debounced work can be run synchronously. */
export function installFakeTimers(): { pending(): number; flush(): void; restore(): void } {
  const original = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };
  const timers = new Map<number, () => void>();
  let next = 1;
  globalThis.setTimeout = ((callback: () => void) => { timers.set(next, callback); return next++; }) as unknown as typeof setTimeout;
  globalThis.clearTimeout = ((id: number) => { timers.delete(id); }) as unknown as typeof clearTimeout;
  return {
    pending: () => timers.size,
    flush: () => {
      for (const [id, callback] of [...timers]) { timers.delete(id); callback(); }
    },
    restore: () => { globalThis.setTimeout = original.setTimeout; globalThis.clearTimeout = original.clearTimeout; },
  };
}
