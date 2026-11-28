import * as assert from 'assert';
import { createVscodeStub, installFakeTimers, loadWithVscode, FakeDocument, VscodeStub } from '../helpers/vscodeStub';

type Module = typeof import('../../src/validation/sqlDiagnosticsProvider');

describe('SQL validation diagnostics', () => {
  let host: VscodeStub;
  let Provider: Module['SqlDiagnosticsProvider'];
  let provider: InstanceType<Module['SqlDiagnosticsProvider']> | undefined;
  let timers: ReturnType<typeof installFakeTimers>;

  beforeEach(() => {
    host = createVscodeStub();
    ({ SqlDiagnosticsProvider: Provider } = loadWithVscode<Module>(host.vscode, 'validation/sqlDiagnosticsProvider'));
    timers = installFakeTimers();
  });
  afterEach(() => {
    provider?.dispose();
    provider = undefined;
    timers.restore();
  });

  /** Opens `text`, activates the provider and returns the diagnostics for the document. */
  function validate(text: string, languageId = 'typescript') {
    const editor = host.open(text, languageId);
    provider = new Provider();
    return { document: editor.document, diagnostics: host.diagnosticsFor(editor.document) };
  }

  it('reports nothing for valid SQL and publishes an empty list', () => {
    const { diagnostics } = validate('const q = "SELECT id, name FROM users WHERE id = 1";');
    assert.deepStrictEqual(diagnostics, []);
  });

  it('reports a warning inside the string for invalid SQL', () => {
    const source = 'const q = "SELECT id, FROM users";';
    const { document, diagnostics } = validate(source);
    assert.strictEqual(diagnostics?.length, 1);
    const [diagnostic] = diagnostics!;
    assert.strictEqual(diagnostic.severity, host.vscode.DiagnosticSeverity.Warning);
    assert.strictEqual(diagnostic.source, 'Inline SQL');
    assert.ok(diagnostic.message.startsWith('SQL: '));
    const start = document.offsetAt(diagnostic.range.start);
    const end = document.offsetAt(diagnostic.range.end);
    assert.ok(start >= source.indexOf('SELECT') && end <= source.lastIndexOf('"') && start < end);
    // The parser reads FROM as a column name and stops at the next token.
    assert.strictEqual(start, source.indexOf('users'));
  });

  it('keeps error messages short', () => {
    const { diagnostics } = validate('const q = "SELECT id, FROM users";');
    assert.ok(diagnostics![0].message.length <= 125, diagnostics![0].message);
    assert.match(diagnostics![0].message, /^SQL: Expected .+ but .+ found$/);
  });

  it('maps error positions onto the right line of multi-line strings, including CRLF documents', () => {
    for (const eol of ['\n', '\r\n']) {
      const source = ['const a = 1;', 'const q = `', '  SELECT id,', '  FROM users', '`;'].join(eol);
      const { document, diagnostics } = validate(source);
      assert.strictEqual(diagnostics?.length, 1);
      assert.strictEqual(diagnostics![0].range.start.line, 3);
      assert.strictEqual(document.offsetAt(diagnostics![0].range.start), source.indexOf('users'));
      provider!.dispose();
    }
  });

  it('accepts host interpolations in value, column and table positions', () => {
    const cases: Array<[string, string]> = [
      ['typescript', 'const q = `SELECT ${cols} FROM ${table} WHERE id = ${id} AND name = \'${name}\'`;'],
      ['python', 'q = f"SELECT {cols} FROM {table} WHERE id = {user_id}"'],
      ['csharp', 'var q = $"SELECT {cols} FROM {table} WHERE id = {id} AND x = @x";'],
    ];
    for (const [languageId, source] of cases) {
      assert.deepStrictEqual(validate(source, languageId).diagnostics, [], languageId);
      provider!.dispose();
    }
  });

  it('places errors after interpolations on the offending token', () => {
    const cases: Array<[string, string]> = [
      ['typescript', 'const q = `SELECT ${someLongExpression(a, b)}, name FROM users WHERE id = ${userId} ORDER users`;'],
      ['python', 'q = f"SELECT {some_long_expression(a, b)}, name FROM users WHERE id = {user_id} ORDER users"'],
      ['csharp', 'var q = $"SELECT {SomeLongExpression(a, b)}, name FROM users WHERE id = {userId} ORDER users";'],
    ];
    for (const [languageId, source] of cases) {
      const { document, diagnostics } = validate(source, languageId);
      assert.strictEqual(diagnostics?.length, 1, languageId);
      assert.strictEqual(document.offsetAt(diagnostics![0].range.start), source.lastIndexOf('users'), languageId);
      provider!.dispose();
    }
  });

  it('places errors after normalized parameters and bracket identifiers on the offending token', () => {
    const source = 'var q = "SELECT [Id], [Name] FROM [dbo].[Users] WHERE Id = @userIdentifier AND Name = @name ORDER Name";';
    const { document, diagnostics } = validate(source, 'csharp');
    assert.strictEqual(diagnostics?.length, 1);
    assert.strictEqual(document.offsetAt(diagnostics![0].range.start), source.lastIndexOf('Name'));
  });

  it('clamps diagnostics for interpolated strings to the string content', () => {
    const source = 'const q = `SELECT ${a}, ${b}, FROM ${t}`;';
    const { document, diagnostics } = validate(source);
    assert.strictEqual(diagnostics?.length, 1);
    assert.ok(document.offsetAt(diagnostics![0].range.start) >= source.indexOf('`') + 1);
    assert.ok(document.offsetAt(diagnostics![0].range.end) <= source.lastIndexOf('`'));
  });

  describe('dialects', () => {
    const tsql = 'SELECT TOP 5 [id] FROM [dbo].[users] WITH (NOLOCK)';
    const postgres = 'SELECT id FROM users WHERE name ILIKE 1';

    it('auto: uses TransactSQL for C# and MySQL for the other host languages', () => {
      assert.deepStrictEqual(validate(`var q = "${tsql}";`, 'csharp').diagnostics, []);
      provider!.dispose();
      for (const languageId of ['typescript', 'javascript', 'typescriptreact', 'javascriptreact', 'java']) {
        assert.strictEqual(validate(`var q = "${tsql}";`, languageId).diagnostics?.length, 1, languageId);
        provider!.dispose();
      }
      assert.strictEqual(validate(`q = "${tsql}"`, 'python').diagnostics?.length, 1);
    });

    it('transactsql: accepts T-SQL from any host language', () => {
      host.settings['validation.dialect'] = 'transactsql';
      assert.deepStrictEqual(validate(`const q = "${tsql}";`).diagnostics, []);
    });

    it('postgresql: accepts casts that MySQL rejects', () => {
      assert.strictEqual(validate(`const q = "${postgres}";`).diagnostics?.length, 1);
      provider!.dispose();
      host.settings['validation.dialect'] = 'postgresql';
      assert.deepStrictEqual(validate(`const q = "${postgres}";`).diagnostics, []);
    });

    it('mysql: an explicit dialect overrides the C# default', () => {
      host.settings['validation.dialect'] = 'mysql';
      assert.strictEqual(validate(`var q = "${tsql}";`, 'csharp').diagnostics?.length, 1);
      provider!.dispose();
      assert.deepStrictEqual(validate('var q = "SELECT `id` FROM `users` LIMIT 5";', 'csharp').diagnostics, []);
    });

    it('sqlite: validates with the SQLite grammar', () => {
      host.settings['validation.dialect'] = 'sqlite';
      // RETURNING is valid SQLite but rejected by the MySQL grammar used for "auto".
      const returning = 'const q = "INSERT INTO t (a) VALUES (1) RETURNING a";';
      assert.deepStrictEqual(validate(returning).diagnostics, []);
      provider!.dispose();
      delete host.settings['validation.dialect'];
      assert.strictEqual(validate(returning).diagnostics?.length, 1);
      provider!.dispose();
      host.settings['validation.dialect'] = 'sqlite';
      provider!.dispose();
      assert.strictEqual(validate('const q = "SELECT id, FROM users";').diagnostics?.length, 1);
    });

    it('falls back to MySQL for unknown dialect values', () => {
      host.settings['validation.dialect'] = 'oracle';
      assert.deepStrictEqual(validate('const q = "SELECT `id` FROM `users`";').diagnostics, []);
    });

    it('revalidates visible editors when the dialect changes', () => {
      const { document } = validate(`const q = "${postgres}";`);
      assert.strictEqual(host.diagnosticsFor(document)?.length, 1);
      host.settings['validation.dialect'] = 'postgresql';
      host.changeConfiguration('inlineSql.validation.dialect');
      assert.deepStrictEqual(host.diagnosticsFor(document), []);
    });
  });

  it('skips clause fragments and procedural statements the parser cannot handle', () => {
    const strings = [
      'ORDER BY created_at DESC, id ASC',
      'AND status = 1 OR status = 2 ',
      'UNION ALL SELECT id FROM archive',
      'EXEC dbo.DoSomething @id = 1, @name = 2',
      'DROP TABLE IF EXISTS #tmp_table_name',
    ];
    for (const sql of strings) {
      assert.deepStrictEqual(validate(`var q = "${sql}";`, 'csharp').diagnostics, [], sql);
      provider!.dispose();
    }
  });

  it('validates each statement of a multi-statement T-SQL block at its own position', () => {
    const source = [
      'var q = @"',
      'SET NOCOUNT ON',
      'UPDATE users SET name = @name WHERE id = @id',
      'DELETE FROM users WHERE id = = 3',
      'INSERT INTO log (id) VALUES (@id)',
      '";',
    ].join('\n');
    const { document, diagnostics } = validate(source, 'csharp');
    assert.strictEqual(diagnostics?.length, 1);
    // Regression: offsets of statements after a keyword boundary were counted twice.
    assert.strictEqual(diagnostics![0].range.start.line, 3);
    assert.strictEqual(document.offsetAt(diagnostics![0].range.start), source.indexOf('= 3'));
  });

  it('locates errors in semicolon-separated blocks and ignores semicolons inside SQL strings', () => {
    const source = "var q = @\"SET NOCOUNT ON; SELECT 'a;b' FROM users; SELECT id, FROM t; SELECT 1\";";
    const { document, diagnostics } = validate(source, 'csharp');
    assert.strictEqual(diagnostics?.length, 1);
    assert.strictEqual(document.offsetAt(diagnostics![0].range.start), source.indexOf('t; SELECT 1'));
  });

  it('ignores quotes and semicolons inside SQL comments when splitting blocks', () => {
    const source = 'var q = @"SET NOCOUNT ON;\n-- don\'t; stop\nSELECT id FROM users; /* it\'s; fine */ SELECT id, FROM t;";';
    const { document, diagnostics } = validate(source, 'csharp');
    assert.strictEqual(diagnostics?.length, 1);
    assert.strictEqual(document.offsetAt(diagnostics![0].range.start), source.lastIndexOf('t;'));
  });

  it('does not validate when disabled and clears diagnostics when it becomes disabled', () => {
    host.settings['validation.enabled'] = false;
    const { document } = validate('const q = "SELECT id, FROM users";');
    assert.strictEqual(host.diagnosticsFor(document), undefined);

    host.settings['validation.enabled'] = true;
    host.changeConfiguration('inlineSql.validation.enabled');
    assert.strictEqual(host.diagnosticsFor(document)?.length, 1);

    host.settings['validation.enabled'] = false;
    host.changeConfiguration('inlineSql.validation.enabled');
    assert.strictEqual(host.diagnostics.size, 0);
    host.events.textDocument.fire({ document });
    assert.strictEqual(timers.pending(), 0);
  });

  it('ignores unrelated configuration changes', () => {
    const { document } = validate('const q = "SELECT id, FROM users";');
    const before = host.diagnosticsFor(document);
    host.changeConfiguration('editor.fontSize');
    assert.strictEqual(host.diagnosticsFor(document), before);
  });

  it('honours inlineSql.languages and unsupported host languages', () => {
    host.settings.languages = ['python'];
    const { document } = validate('const q = "SELECT id, FROM users";');
    assert.deepStrictEqual(host.diagnosticsFor(document), []);
    provider!.dispose();

    delete host.settings.languages;
    const other = validate('SELECT id, FROM users', 'sql').document;
    assert.strictEqual(host.diagnosticsFor(other), undefined);
    host.events.textDocument.fire({ document: other });
    assert.strictEqual(timers.pending(), 0);
  });

  it('debounces validation after edits and validates the latest text once', () => {
    const { document } = validate('const q = "SELECT id FROM users";');
    document.text = 'const q = "SELECT id, FROM users";';
    host.events.textDocument.fire({ document });
    host.events.textDocument.fire({ document });
    assert.strictEqual(timers.pending(), 1);
    assert.deepStrictEqual(host.diagnosticsFor(document), []);
    timers.flush();
    assert.strictEqual(host.diagnosticsFor(document)?.length, 1);
  });

  it('validates a document when its editor becomes active', () => {
    provider = new Provider();
    const editor = host.open('q = "SELECT id, FROM users"', 'python');
    host.events.activeEditor.fire(editor);
    assert.strictEqual(host.diagnosticsFor(editor.document)?.length, 1);
    host.events.activeEditor.fire(undefined);
  });

  it('drops diagnostics and pending work when a document closes', () => {
    const { document } = validate('const q = "SELECT id, FROM users";');
    host.events.textDocument.fire({ document });
    assert.strictEqual(timers.pending(), 1);
    host.events.closeDocument.fire(document);
    assert.strictEqual(timers.pending(), 0);
    assert.strictEqual(host.diagnosticsFor(document), undefined);
  });

  it('releases listeners, timers and the diagnostic collection on dispose', () => {
    validate('const q = "SELECT id, FROM users";');
    host.events.textDocument.fire({ document: new FakeDocument('const q = "SELECT 1 FROM t";', 'typescript', '/project/other.ts') });
    assert.strictEqual(timers.pending(), 1);
    provider!.dispose();
    provider = undefined;
    assert.strictEqual(timers.pending(), 0);
    assert.strictEqual(host.listenerCount(), 0);
    assert.strictEqual(host.collection.disposed, true);
  });
});
