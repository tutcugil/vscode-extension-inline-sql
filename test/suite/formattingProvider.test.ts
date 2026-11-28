import * as assert from 'assert';
import { createVscodeStub, loadWithVscode, FakeEditor, Position, Uri, VscodeStub } from '../helpers/vscodeStub';
import { extractStrings } from '../../src/detection/stringExtractor';
import { formatLiteral } from '../../src/formatting/formatLiteral';
import { validateFormatOptions } from '../../src/formatting/formatOptions';

type Module = typeof import('../../src/formatting/sqlFormattingProvider');

describe('SQL formatting commands', () => {
  let host: VscodeStub;
  let provider: InstanceType<Module['SqlFormattingProvider']>;
  const originalConsoleError = console.error;
  let consoleErrors: unknown[][];

  beforeEach(() => {
    host = createVscodeStub();
    const { SqlFormattingProvider } = loadWithVscode<Module>(host.vscode, 'formatting/sqlFormattingProvider');
    provider = new SqlFormattingProvider();
    consoleErrors = [];
    console.error = (...args: unknown[]) => { consoleErrors.push(args); };
  });
  afterEach(() => {
    provider.dispose();
    console.error = originalConsoleError;
  });

  /** Opens `source` with the cursor at the `|` marker (or at the start when there is none). */
  function open(source: string, languageId = 'typescript'): FakeEditor {
    const cursor = source.indexOf('|');
    const editor = host.open(source.replace('|', ''), languageId);
    editor.selection.active = editor.document.positionAt(Math.max(cursor, 0));
    return editor;
  }

  describe('format SQL at cursor', () => {
    it('formats only the string under the cursor', async () => {
      const editor = open('const a = "select id from users"; const b = "select na|me from accounts";');
      await provider.formatSqlAtCursor();
      assert.strictEqual(editor.document.text, 'const a = "select id from users"; const b = "SELECT\\n    name\\nFROM\\n    accounts";');
      assert.strictEqual(editor.editCalls, 1);
    });

    it('works with the cursor at either edge of the string content', async () => {
      for (const source of ['const a = "|select id from users";', 'const a = "select id from users|";']) {
        const editor = open(source);
        await provider.formatSqlAtCursor();
        assert.strictEqual(editor.document.text, 'const a = "SELECT\\n    id\\nFROM\\n    users";');
      }
    });

    it('tells the user when the cursor is not inside SQL and leaves the document alone', async () => {
      const editor = open('const n = |1; const a = "select id from users"; const s = "plain text";');
      await provider.formatSqlAtCursor();
      assert.strictEqual(editor.editCalls, 0);
      assert.deepStrictEqual(host.messages.info, ['Inline SQL: Cursor is not inside a SQL string.']);
    });

    it('warns when there is no active editor', async () => {
      await provider.formatSqlAtCursor();
      assert.deepStrictEqual(host.messages.warning, ['Inline SQL: No active editor.']);
    });

    it('indents multi-line template literals relative to the host line and keeps interpolations', async () => {
      const editor = open(['function load() {', '  const q = `', '    select id from users where id = ${userId|}', '  `;', '}'].join('\n'));
      await provider.formatSqlAtCursor();
      assert.strictEqual(editor.document.text, [
        'function load() {', '  const q = `', '      SELECT', '          id', '      FROM', '          users', '      WHERE', '          id = ${userId}', '  `;', '}',
      ].join('\n'));
    });

    it('formats a Java text block in place without changing its indentation', async () => {
      const editor = open('class A {\n    String q = """\n        select id from |users\n        """;\n}', 'java');
      await provider.formatSqlAtCursor();
      assert.strictEqual(editor.document.text,
        'class A {\n    String q = """\n        SELECT\n            id\n        FROM\n            users\n        """;\n}');
      const once = editor.document.text;
      editor.selection.active = new Position(2, 10);
      await provider.formatSqlAtCursor();
      assert.strictEqual(editor.document.text, once);
    });

    it('leaves the document unchanged and warns when a string cannot be formatted safely', async () => {
      const source = 'const a = "select id\\nfrom users";';
      const editor = open(source.replace('select', 'sel|ect'));
      await provider.formatSqlAtCursor();
      assert.strictEqual(editor.document.text, source);
      assert.strictEqual(editor.editCalls, 0);
      assert.strictEqual(host.messages.warning.length, 1);
      assert.match(host.messages.warning[0], /Failed to format SQL/);
      assert.strictEqual(consoleErrors.length, 1);
    });

    it('does not format languages disabled in settings', async () => {
      host.settings.languages = ['python'];
      const editor = open('const a = "sel|ect id from users";');
      await provider.formatSqlAtCursor();
      assert.strictEqual(editor.editCalls, 0);
    });
  });

  describe('format all SQL', () => {
    it('formats every region with a single edit and reports the count', async () => {
      const editor = open('const a = "select id from users";\nconst n = "not sql";\nconst b = `select 1 from dual`;');
      await provider.formatAllSqlInDocument();
      assert.strictEqual(editor.document.text,
        'const a = "SELECT\\n    id\\nFROM\\n    users";\nconst n = "not sql";\nconst b = `SELECT\n        1\n    FROM\n        dual`;');
      assert.strictEqual(editor.editCalls, 1);
      assert.deepStrictEqual(host.messages.info, ['Inline SQL: Formatted 2 SQL region(s).']);
    });

    it('skips strings that cannot be formatted safely but formats the rest', async () => {
      const editor = open('const a = "select id\\nfrom users"; const b = "select 1 from dual";');
      await provider.formatAllSqlInDocument();
      assert.strictEqual(editor.document.text, 'const a = "select id\\nfrom users"; const b = "SELECT\\n    1\\nFROM\\n    dual";');
      assert.deepStrictEqual(host.messages.info, ['Inline SQL: Formatted 1 SQL region(s).']);
      assert.strictEqual(host.messages.warning.length, 1);
    });

    it('summarizes several unformattable strings in one warning', async () => {
      const editor = open('const a = "select id\\nfrom users"; const b = "select name\\nfrom orders"; const c = "select 1 from dual";');
      await provider.formatAllSqlInDocument();
      assert.ok(editor.document.text.endsWith('const c = "SELECT\\n    1\\nFROM\\n    dual";'));
      assert.deepStrictEqual(host.messages.info, ['Inline SQL: Formatted 1 SQL region(s).']);
      assert.strictEqual(host.messages.warning.length, 1);
      assert.match(host.messages.warning[0], /^Inline SQL: Failed to format 2 SQL region\(s\) — /);
    });

    it('reports when the document has no SQL and does nothing without an editor', async () => {
      await provider.formatAllSqlInDocument();
      assert.deepStrictEqual(host.messages, { error: [], warning: [], info: [] });
      const editor = open('const a = "hello";');
      await provider.formatAllSqlInDocument();
      assert.strictEqual(editor.editCalls, 0);
      assert.deepStrictEqual(host.messages.info, ['Inline SQL: No SQL regions found.']);
    });

    it('formats SQL in every supported host language', async () => {
      const cases: Array<[string, string, string]> = [
        ['python', 'q = "select id from users"', 'q = "SELECT\\n    id\\nFROM\\n    users"'],
        ['java', 'String q = "select id from users";', 'String q = "SELECT\\n    id\\nFROM\\n    users";'],
        ['csharp', 'var q = @"select id from users";', 'var q = @"SELECT\n        id\n    FROM\n        users";'],
        ['javascriptreact', "const q = 'select id from users';", "const q = 'SELECT\\n    id\\nFROM\\n    users';"],
      ];
      for (const [languageId, source, expected] of cases) {
        const editor = open(source, languageId);
        await provider.formatAllSqlInDocument();
        assert.strictEqual(editor.document.text, expected, languageId);
      }
    });
  });

  describe('formatting settings', () => {
    it('applies indent, uppercase and dialect settings', async () => {
      host.settings['formatting.indent'] = 2;
      host.settings['formatting.uppercase'] = false;
      host.settings['formatting.dialect'] = 'postgresql';
      const editor = open('const a = "sel|ect id::text from users";');
      await provider.formatSqlAtCursor();
      assert.strictEqual(editor.document.text, 'const a = "select\\n  id::text\\nfrom\\n  users";');
    });

    it('reads settings for the document resource', async () => {
      const editor = open('const a = "sel|ect id from users";');
      await provider.formatSqlAtCursor();
      assert.ok(host.configurationScopes.length > 0);
      assert.ok(host.configurationScopes.every(scope => scope === editor.document.uri));
    });

    it('rejects an unknown dialect setting with a warning instead of editing', async () => {
      host.settings['formatting.dialect'] = 'klingon';
      const editor = open('const a = "sel|ect id from users";');
      await provider.formatSqlAtCursor();
      await provider.formatAllSqlInDocument();
      assert.strictEqual(editor.editCalls, 0);
      assert.strictEqual(host.messages.warning.length, 2);
      assert.match(host.messages.warning[0], /Invalid formatter configuration — language must be one of/);
    });

    it('uses a .sql-formatter.json from the workspace over the settings', async () => {
      const root = new Uri('/project');
      host.vscode.workspace.getWorkspaceFolder = () => ({ uri: root });
      const file = '{"keywordCase":"lower","tabWidth":1}';
      host.vscode.workspace.fs.stat = async uri => {
        if (uri.path !== '/project/.sql-formatter.json') { throw Object.assign(new Error('Not found'), { code: 'FileNotFound' }); }
        return { size: file.length };
      };
      host.vscode.workspace.fs.readFile = async () => Buffer.from(file);
      const editor = open('const a = "SEL|ECT id FROM users";');
      await provider.formatSqlAtCursor();
      assert.strictEqual(editor.document.text, 'const a = "select\\n id\\nfrom\\n users";');
    });
  });
});

describe('Formatter option validation', () => {
  it('accepts every supported option', () => {
    const options = {
      language: 'postgresql', keywordCase: 'upper', identifierCase: 'lower', dataTypeCase: 'preserve', functionCase: 'upper',
      indentStyle: 'tabularLeft', logicalOperatorNewline: 'after', useTabs: true, denseOperators: false,
      newlineBeforeSemicolon: true, tabWidth: 0, expressionWidth: 10000, linesBetweenQueries: 100,
    };
    assert.deepStrictEqual(validateFormatOptions(options), options);
    assert.deepStrictEqual(validateFormatOptions({}), {});
  });

  it('rejects wrong types, out-of-range numbers and unknown enum values', () => {
    const invalid: Array<Record<string, unknown>> = [
      { tabWidth: -1 }, { tabWidth: 17 }, { tabWidth: 2.5 }, { tabWidth: '2' }, { expressionWidth: 0 }, { linesBetweenQueries: 101 },
      { useTabs: 'true' }, { denseOperators: 1 }, { keywordCase: 'UPPER' }, { language: 'SQL' }, { indentStyle: 'tabs' },
      { logicalOperatorNewline: true }, { $schema: 1 },
    ];
    for (const options of invalid) {
      assert.throws(() => validateFormatOptions(options), Error, JSON.stringify(options));
    }
  });

  it('rejects non-object configurations', () => {
    for (const value of [null, undefined, 'x', 3, [], [{}]]) {
      assert.throws(() => validateFormatOptions(value), /Expected a JSON object/);
    }
  });

  it('names the offending key and allowed values in error messages', () => {
    assert.throws(() => validateFormatOptions({ keywordCase: 'x' }), /keywordCase must be one of: preserve, upper, lower\./);
    assert.throws(() => validateFormatOptions({ tabWidth: 99 }), /tabWidth must be an integer between 0 and 16\./);
    assert.throws(() => validateFormatOptions({ useTabs: 0 }), /useTabs must be a boolean\./);
  });
});

describe('formatLiteral options and host languages', () => {
  const first = (source: string, languageId: string) => extractStrings(source, languageId)[0];

  it('applies keyword case, tab width and tabs', () => {
    const literal = first('const q = `select id from users`;', 'typescript');
    assert.strictEqual(formatLiteral(literal, 'typescript', { language: 'sql', keywordCase: 'preserve', tabWidth: 2 }), 'select\n    id\n  from\n    users');
    assert.strictEqual(formatLiteral(literal, 'typescript', { language: 'sql', keywordCase: 'upper', useTabs: true }), 'SELECT\n\t\tid\n\tFROM\n\t\tusers');
  });

  it('supports dialect-specific syntax through the language option', () => {
    const literal = first('var q = @"select top 5 [id] from [dbo].[users] where id = @id";', 'csharp');
    assert.throws(() => formatLiteral(literal, 'csharp', { language: 'sql' }));
    const result = formatLiteral(literal, 'csharp', { language: 'transactsql', keywordCase: 'upper' });
    assert.ok(result.includes('[dbo].[users]') && result.includes('@id') && result.includes('TOP 5'));
  });

  it('keeps real line breaks in multi-line host strings and escapes them in single-line ones', () => {
    const cases: Array<[string, string, boolean]> = [
      ['typescript', 'const q = `select id from users`;', true],
      ['python', 'q = """select id from users"""', true],
      ['python', "q = f'''select id from users where id = {uid}'''", true],
      ['csharp', 'var q = @"select id from users";', true],
      ['csharp', 'var q = $@"select id from users where id = {id}";', true],
      ['java', 'String q = """\n    select id from users""";', true],
      ['typescript', "const q = 'select id from users';", false],
      ['python', 'q = "select id from users"', false],
      ['java', 'String q = "select id from users";', false],
      ['csharp', 'var q = "select id from users";', false],
      ['csharp', 'var q = $"select id from users where id = {id}";', false],
    ];
    for (const [languageId, source, multiline] of cases) {
      const result = formatLiteral(first(source, languageId), languageId, { language: 'sql', keywordCase: 'upper', tabWidth: 2 });
      assert.strictEqual(result.includes('\n'), multiline, source);
      assert.strictEqual(result.includes('\\n'), !multiline, source);
      assert.ok(result.replace(/\\n/g, ' ').replace(/\s+/g, ' ').trim().startsWith('SELECT id FROM users'), source);
    }
  });

  it('never changes quotes, parameters or SQL string contents', () => {
    const cases: Array<[string, string]> = [
      ['java', 'String q = "select a from t where b = ? and c = \'it\'\'s\'";'],
      ['typescript', 'const q = "select a from t where b = \'x  y\' and c = \'SELECT\'";'],
      ['python', 'q = f"""\n    select a from t where a = {a!r} and b = \'{{}}\' and c = {d["k"]:>10}\n"""'],
      ['csharp', 'var q = $$"""\n    select a from t where b = {{id}} and j = \'{"a":1}\'\n    """;'],
    ];
    const squash = (text: string) => text.replace(/\\n/g, '').replace(/\s+/g, '').toLowerCase();
    for (const [languageId, source] of cases) {
      const literal = first(source, languageId);
      const result = formatLiteral(literal, languageId, { language: 'sql', keywordCase: 'upper' });
      assert.strictEqual(squash(result), squash(literal.content), source);
      assert.notStrictEqual(result, literal.content);
    }
    const literal = first('const q = "select a from t where c = \'x  y\'";', 'typescript');
    assert.ok(formatLiteral(literal, 'typescript', { language: 'sql' }).includes("'x  y'"));
  });

  it('keeps CRLF framing lines of a multi-line literal', () => {
    const literal = first('  const q = `\r\n    select a from t\r\n  `;', 'typescript');
    const result = formatLiteral(literal, 'typescript', { language: 'sql', keywordCase: 'upper', tabWidth: 2 }, '  ');
    assert.ok(result.startsWith('\r\n    SELECT'));
    assert.ok(result.endsWith('\r\n  '));
  });

  it('refuses invalid SQL instead of guessing', () => {
    const literal = first('const q = "select (a from t where";', 'typescript');
    assert.throws(() => formatLiteral(literal, 'typescript', { language: 'sql' }));
  });
});
