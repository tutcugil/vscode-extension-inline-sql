import * as assert from 'assert';
import { createVscodeStub, installFakeTimers, loadWithVscode, FakeDocument, FakeEditor, VscodeStub } from '../helpers/vscodeStub';

type Module = typeof import('../../src/highlighting/sqlDecorationProvider');

// Light-theme colours identify each decoration category.
const COLOR = {
  comment: '#008000', keyword: '#0000FF', type: '#2E8B57', fn: '#FF00FF', number: '#FF0000',
  star: '#808080', identifier: '#111111', bracket: '#444444', interpolation: '#AF6E0E', punctuation: '#555555',
};

describe('SQL highlighting decorations', () => {
  let host: VscodeStub;
  let Provider: Module['SqlDecorationProvider'];
  let provider: InstanceType<Module['SqlDecorationProvider']> | undefined;
  let timers: ReturnType<typeof installFakeTimers>;

  beforeEach(() => {
    host = createVscodeStub();
    ({ SqlDecorationProvider: Provider } = loadWithVscode<Module>(host.vscode, 'highlighting/sqlDecorationProvider'));
    timers = installFakeTimers();
  });
  afterEach(() => {
    provider?.dispose();
    provider = undefined;
    timers.restore();
  });

  function decorate(text: string, languageId = 'typescript'): FakeEditor {
    provider?.dispose();
    host.decorationTypes.length = 0;
    const editor = host.open(text, languageId);
    provider = new Provider();
    return editor;
  }
  const texts = (editor: FakeEditor, color: string, bold?: boolean) => editor.decorated(host.decorationTypes, color, bold);

  it('creates one decoration type per token category with light and dark colours', () => {
    provider = new Provider();
    assert.strictEqual(host.decorationTypes.length, 11);
    for (const type of host.decorationTypes) {
      assert.match(type.options.light!.color, /^#[0-9A-F]{6}$/i);
      assert.match(type.options.dark!.color, /^#[0-9A-F]{6}$/i);
    }
  });

  it('classifies statement keywords, clauses, identifiers, numbers, stars and punctuation', () => {
    const editor = decorate('const q = "SELECT u.id, * FROM users u WHERE u.age >= 18.5 AND u.n = 3";');
    assert.deepStrictEqual(texts(editor, COLOR.keyword, true), ['SELECT']);
    assert.deepStrictEqual(texts(editor, COLOR.keyword, false), ['FROM', 'WHERE', 'AND']);
    assert.deepStrictEqual(texts(editor, COLOR.identifier), ['u', 'id', 'users', 'u', 'u', 'age', 'u', 'n']);
    assert.deepStrictEqual(texts(editor, COLOR.number), ['18.5', '3']);
    assert.deepStrictEqual(texts(editor, COLOR.star), ['*']);
    assert.deepStrictEqual(texts(editor, COLOR.punctuation), ['.', ',', '.', '>', '=', '.', '.', '=']);
  });

  it('only decorates text inside SQL strings', () => {
    const source = 'const select = from(where); const label = "hello world"; const q = "SELECT id FROM users";';
    const editor = decorate(source);
    const sqlStart = source.indexOf('SELECT id');
    for (const ranges of editor.decorations.values()) {
      for (const { range } of ranges) {
        assert.ok(editor.document.offsetAt(range.start) >= sqlStart);
        assert.ok(editor.document.offsetAt(range.end) <= source.lastIndexOf('"'));
      }
    }
    assert.deepStrictEqual(texts(editor, COLOR.identifier), ['id', 'users']);
  });

  it('is case-insensitive and distinguishes data types and function calls from identifiers', () => {
    const editor = decorate('const q = "select count(*), Max (price), cast(x as varchar), count from t";');
    assert.deepStrictEqual(texts(editor, COLOR.keyword, true), ['select']);
    assert.deepStrictEqual(texts(editor, COLOR.fn), ['count', 'Max', 'cast']);
    assert.deepStrictEqual(texts(editor, COLOR.type), ['varchar']);
    // "count" without parentheses is a column name.
    assert.deepStrictEqual(texts(editor, COLOR.identifier), ['price', 'x', 'count', 't']);
    assert.deepStrictEqual(texts(editor, COLOR.keyword, false), ['as', 'from']);
  });

  it('colours SQL comments as a whole and nothing inside them', () => {
    const editor = decorate('const q = `SELECT id -- pick FROM 1 *\n  FROM t /* WHERE x = 2 */ WHERE a = 1 /* open`;');
    assert.deepStrictEqual(texts(editor, COLOR.comment), ['-- pick FROM 1 *', '/* WHERE x = 2 */', '/* open']);
    assert.deepStrictEqual(texts(editor, COLOR.keyword, false), ['FROM', 'WHERE']);
    assert.deepStrictEqual(texts(editor, COLOR.number), ['1']);
    assert.deepStrictEqual(texts(editor, COLOR.star), []);
  });

  it('colours bracket identifiers without classifying their content as keywords', () => {
    const editor = decorate('var q = "SELECT [order], [select] FROM [dbo].[Users 1]";', 'csharp');
    assert.deepStrictEqual(texts(editor, COLOR.bracket), ['[', ']', '[', ']', '[', ']', '[', ']']);
    assert.deepStrictEqual(texts(editor, COLOR.identifier), ['order', 'select', 'dbo', 'Users 1']);
    assert.deepStrictEqual(texts(editor, COLOR.keyword, true), ['SELECT']);
    assert.deepStrictEqual(texts(editor, COLOR.number), []);
  });

  it('colours host interpolations as a unit in each host language', () => {
    const cases: Array<[string, string, string[]]> = [
      ['typescript', 'const q = `SELECT a FROM ${table} WHERE id = ${user.id}`;', ['${table}', '${user.id}']],
      ['python', 'q = f"SELECT a FROM {table} WHERE id = {user_id}"', ['{table}', '{user_id}']],
      ['csharp', 'var q = $"SELECT a FROM {table} WHERE id = {user.Id}";', ['{table}', '{user.Id}']],
    ];
    for (const [languageId, source, expected] of cases) {
      const editor = decorate(source, languageId);
      assert.deepStrictEqual(texts(editor, COLOR.interpolation), expected, languageId);
      assert.deepStrictEqual(texts(editor, COLOR.identifier), ['a', 'id'], languageId);
    }
  });

  it('splits bracket identifiers around interpolations', () => {
    const editor = decorate('var q = $"SELECT a FROM [QUEUE_{suffix}_DONE]";', 'csharp');
    assert.deepStrictEqual(texts(editor, COLOR.interpolation), ['{suffix}']);
    assert.deepStrictEqual(texts(editor, COLOR.identifier).sort(), ['QUEUE_', '_DONE', 'a']);
  });

  it('maps ranges to the right lines in multi-line strings, including CRLF documents', () => {
    for (const eol of ['\n', '\r\n']) {
      const editor = decorate(['const a = 1;', 'const q = `', '  SELECT id', '  FROM users', '`;'].join(eol));
      const keywordType = host.decorationTypes.find(t => t.options.light?.color === COLOR.keyword && !t.options.light.fontWeight)!;
      const [from] = editor.decorations.get(keywordType.id)!;
      assert.deepStrictEqual([from.range.start.line, from.range.start.character, from.range.end.line, from.range.end.character], [3, 2, 3, 6]);
      assert.deepStrictEqual(texts(editor, COLOR.identifier), ['id', 'users']);
    }
  });

  it('decorates SQL in Java text blocks and Python triple-quoted strings', () => {
    let editor = decorate('String q = """\n    SELECT id\n    FROM users\n    """;', 'java');
    assert.deepStrictEqual(texts(editor, COLOR.identifier), ['id', 'users']);
    editor = decorate('q = """\nSELECT id\nFROM users\n"""', 'python');
    assert.deepStrictEqual(texts(editor, COLOR.keyword, true), ['SELECT']);
  });

  it('clears decorations for unsupported languages and for languages disabled in settings', () => {
    let editor = decorate('SELECT id FROM users', 'sql');
    assert.strictEqual(editor.decorations.size, 11);
    assert.ok([...editor.decorations.values()].every(ranges => ranges.length === 0));

    host.settings.languages = ['python'];
    editor = decorate('const q = "SELECT id FROM users";');
    assert.ok([...editor.decorations.values()].every(ranges => ranges.length === 0));
  });

  it('honours inlineSql.detection.minKeywords and refreshes when settings change', () => {
    const editor = decorate('const m = "Please SELECT one option FROM the list";');
    assert.deepStrictEqual(texts(editor, COLOR.keyword, true), ['SELECT']);
    host.settings['detection.minKeywords'] = 5;
    host.changeConfiguration('inlineSql.detection.minKeywords');
    assert.deepStrictEqual(texts(editor, COLOR.keyword, true), []);
    const calls = editor.setDecorationsCalls;
    host.changeConfiguration('editor.fontSize');
    assert.strictEqual(editor.setDecorationsCalls, calls);
  });

  it('debounces updates after edits to the active document', () => {
    const editor = decorate('const q = "SELECT id FROM users";');
    editor.document.text = 'const q = "SELECT id, name FROM users";';
    host.events.textDocument.fire({ document: editor.document });
    host.events.textDocument.fire({ document: editor.document });
    assert.strictEqual(timers.pending(), 1);
    assert.strictEqual(texts(editor, COLOR.identifier).length, 2);
    timers.flush();
    assert.deepStrictEqual(texts(editor, COLOR.identifier), ['id', 'name', 'users']);
  });

  it('ignores edits to other documents and skips editors that are no longer visible', () => {
    const editor = decorate('const q = "SELECT id FROM users";');
    const other = new FakeEditor(new FakeDocument('x', 'typescript', '/project/other.ts'));
    host.events.textDocument.fire({ document: other.document });
    assert.strictEqual(timers.pending(), 0);

    host.events.textDocument.fire({ document: editor.document });
    host.vscode.window.activeTextEditor = other;
    host.vscode.window.visibleTextEditors = [other];
    const calls = editor.setDecorationsCalls;
    timers.flush();
    assert.strictEqual(editor.setDecorationsCalls, calls);
  });

  it('decorates every visible editor in split views, initially and after edits', () => {
    const left = new FakeEditor(new FakeDocument('const a = "SELECT id FROM users";', 'typescript', '/project/a.ts'));
    const right = new FakeEditor(new FakeDocument('q = "SELECT name FROM orders"', 'python', '/project/b.py'));
    host.vscode.window.activeTextEditor = left;
    host.vscode.window.visibleTextEditors = [left, right];
    provider = new Provider();
    assert.deepStrictEqual(texts(right, COLOR.identifier), ['name', 'orders']);

    right.document.text = 'q = "SELECT name, total FROM orders"';
    host.events.textDocument.fire({ document: right.document });
    timers.flush();
    assert.deepStrictEqual(texts(right, COLOR.identifier), ['name', 'total', 'orders']);
  });

  it('decorates editors that become visible without focus', () => {
    provider = new Provider();
    const editor = new FakeEditor(new FakeDocument('q = "SELECT id FROM users"', 'python', '/project/c.py'));
    host.vscode.window.visibleTextEditors = [editor];
    host.events.visibleEditors.fire([editor]);
    assert.deepStrictEqual(texts(editor, COLOR.identifier), ['id', 'users']);
  });

  it('covers host interpolations with nested braces completely', () => {
    const editor = decorate('const q = `SELECT ${fn({ a: 1 })} FROM users WHERE id = ${ids[0]}`;');
    assert.deepStrictEqual(texts(editor, COLOR.interpolation), ['${fn({ a: 1 })}', '${ids[0]}']);
    assert.deepStrictEqual(texts(editor, COLOR.identifier), ['users', 'id']);
  });

  it('splits bracket identifiers around real host interpolations', () => {
    const editor = decorate('var q = $"SELECT [Name] FROM [Queue_{suffix}_Items]";', 'csharp');
    assert.deepStrictEqual(texts(editor, COLOR.interpolation), ['{suffix}']);
    assert.deepStrictEqual(texts(editor, COLOR.identifier), ['Name', 'Queue_', '_Items']);
  });

  it('decorates an editor when it becomes active', () => {
    provider = new Provider();
    const editor = host.open('q = "SELECT id FROM users"', 'python');
    host.events.activeEditor.fire(editor);
    assert.deepStrictEqual(texts(editor, COLOR.identifier), ['id', 'users']);
    host.events.activeEditor.fire(undefined);
  });

  it('disposes decoration types, listeners and pending timers', () => {
    const editor = decorate('const q = "SELECT id FROM users";');
    host.events.textDocument.fire({ document: editor.document });
    assert.strictEqual(timers.pending(), 1);
    provider!.dispose();
    provider = undefined;
    assert.strictEqual(timers.pending(), 0);
    assert.strictEqual(host.listenerCount(), 0);
    assert.ok(host.decorationTypes.every(type => type.disposed));
  });
});
