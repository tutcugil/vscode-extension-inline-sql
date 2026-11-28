import * as assert from 'assert';
import { detectSqlRegions, findSqlRegionAtOffset, isSqlString } from '../../src/detection/sqlDetector';
import { extractStrings } from '../../src/detection/stringExtractor';
import { interpolationEnd, transformInterpolations } from '../../src/detection/interpolations';
import {
  ALL_KEYWORDS_PATTERN, ALL_SQL_KEYWORDS, MIN_SQL_STRING_LENGTH, SQL_STATEMENT_KEYWORDS,
  buildKeywordPattern, matchesSqlStatementStart,
} from '../../src/detection/patterns';

const sqlTexts = (source: string, languageId: string) => detectSqlRegions(source, languageId).map(r => r.sqlText);

describe('Detection per host language', () => {
  it('treats the React language ids like their base languages', () => {
    const source = 'const q = `SELECT id FROM users WHERE id = ${id}`;';
    for (const languageId of ['typescript', 'javascript', 'typescriptreact', 'javascriptreact']) {
      assert.deepStrictEqual(sqlTexts(source, languageId), ['SELECT id FROM users WHERE id = __P__'], languageId);
    }
  });

  it('returns nothing for unsupported languages', () => {
    for (const languageId of ['sql', 'ruby', 'plaintext', '']) {
      assert.deepStrictEqual(detectSqlRegions('q = "SELECT id FROM users"', languageId), []);
      assert.deepStrictEqual(extractStrings('q = "SELECT id FROM users"', languageId), []);
    }
  });

  it('uses a T-SQL parameter placeholder for C# and an identifier placeholder elsewhere', () => {
    assert.deepStrictEqual(sqlTexts('var q = $"SELECT a FROM t WHERE id = {id}";', 'csharp'), ['SELECT a FROM t WHERE id = @__p__']);
    assert.deepStrictEqual(sqlTexts('q = f"SELECT a FROM t WHERE id = {uid}"', 'python'), ['SELECT a FROM t WHERE id = __P__']);
  });

  it('reports region offsets that address the original source, not the placeholder text', () => {
    const source = 'const q = `SELECT a FROM t WHERE id = ${user.id} AND b = ${b}`;';
    const [region] = detectSqlRegions(source, 'typescript');
    assert.strictEqual(source.slice(region.startOffset, region.endOffset), 'SELECT a FROM t WHERE id = ${user.id} AND b = ${b}');
    assert.strictEqual(region.literal?.content, source.slice(region.startOffset, region.endOffset));
    assert.strictEqual(region.sqlText, 'SELECT a FROM t WHERE id = __P__ AND b = __P__');
    assert.strictEqual(region.languageId, 'typescript');
  });

  it('does not substitute braces in strings that are not interpolated', () => {
    const json = 'SELECT a FROM t WHERE j = \'{"a": 1}\'';
    assert.deepStrictEqual(sqlTexts(`String q = "${json.replace(/"/g, '\\"')}";`, 'java'), [json.replace(/"/g, '\\"')]);
    assert.deepStrictEqual(sqlTexts(`q = """${json}"""`, 'python'), [json]);
    assert.deepStrictEqual(sqlTexts(`var q = @"SELECT a FROM t WHERE j = '{0}'";`, 'csharp'), ["SELECT a FROM t WHERE j = '{0}'"]);
    assert.deepStrictEqual(sqlTexts("const q = 'SELECT a FROM t WHERE j = ${x}';", 'typescript'), ['SELECT a FROM t WHERE j = ${x}']);
  });

  it('keeps escaped braces and substitutes multi-dollar raw interpolations', () => {
    assert.deepStrictEqual(sqlTexts('q = f"SELECT a FROM t WHERE j = \'{{}}\' AND id = {uid}"', 'python'), ["SELECT a FROM t WHERE j = '{{}}' AND id = __P__"]);
    assert.deepStrictEqual(sqlTexts('var q = $$"""SELECT a FROM t WHERE j = \'{x}\' AND id = {{id}}""";', 'csharp'), ["SELECT a FROM t WHERE j = '{x}' AND id = @__p__"]);
  });

  it('detects SQL in every string flavour of each language', () => {
    const cases: Array<[string, string]> = [
      ['typescript', 'const q = "SELECT 1 FROM a";'],
      ['typescript', "const q = 'SELECT 1 FROM a';"],
      ['typescript', 'const q = `SELECT 1 FROM a`;'],
      ['python', "q = 'SELECT 1 FROM a'"],
      ['python', 'q = "SELECT 1 FROM a"'],
      ['python', "q = '''SELECT 1 FROM a'''"],
      ['python', 'q = """SELECT 1 FROM a"""'],
      ['python', 'q = rb"SELECT 1 FROM a"'],
      ['java', 'String q = "SELECT 1 FROM a";'],
      ['java', 'String q = """\nSELECT 1 FROM a""";'],
      ['csharp', 'var q = "SELECT 1 FROM a";'],
      ['csharp', 'var q = @"SELECT 1 FROM a";'],
      ['csharp', 'var q = $"SELECT 1 FROM a";'],
      ['csharp', 'var q = $@"SELECT 1 FROM a";'],
      ['csharp', 'var q = @$"SELECT 1 FROM a";'],
      ['csharp', 'var q = """SELECT 1 FROM a""";'],
    ];
    for (const [languageId, source] of cases) {
      assert.deepStrictEqual(sqlTexts(source, languageId), ['SELECT 1 FROM a'], source);
    }
  });

  it('ignores SQL-looking text in comments of every language', () => {
    const cases: Array<[string, string]> = [
      ['typescript', '// "SELECT 1 FROM a"\n/* "SELECT 2 FROM b" */ const q = "SELECT 3 FROM c";'],
      ['python', '# "SELECT 1 FROM a"\nq = "SELECT 3 FROM c"'],
      ['java', '// "SELECT 1 FROM a"\n/* "SELECT 2 FROM b" */ String q = "SELECT 3 FROM c";'],
      ['csharp', '/// "SELECT 1 FROM a"\n/* "SELECT 2 FROM b" */ var q = "SELECT 3 FROM c";'],
    ];
    for (const [languageId, source] of cases) {
      assert.deepStrictEqual(sqlTexts(source, languageId), ['SELECT 3 FROM c'], languageId);
    }
  });

  it('survives unterminated strings, comments and interpolations', () => {
    for (const [languageId, source] of [
      ['typescript', 'const q = `SELECT 1 FROM a ${'], ['typescript', 'const q = "SELECT 1 FROM a'], ['typescript', '/* SELECT'],
      ['python', 'q = """SELECT 1 FROM a'], ['python', 'q = f"SELECT {'], ['java', 'String q = """\nSELECT'], ['csharp', 'var q = @"SELECT 1 FROM a'],
      ['csharp', 'var q = $"SELECT {'], ['csharp', 'var q = """SELECT'],
    ]) {
      assert.deepStrictEqual(detectSqlRegions(source, languageId), [], source);
    }
  });

  it('stays linear on large documents', () => {
    const line = 'const q1 = `SELECT a, b FROM users WHERE id = ${id}`; // c\nfunction f(a, b) { return a / b; }\n';
    const regions = detectSqlRegions(line.repeat(5000), 'typescript');
    assert.strictEqual(regions.length, 5000);
  });
});

describe('minKeywords parameter', () => {
  const sentence = 'Please SELECT one option FROM the list';
  it('controls keyword scoring but not statements that start with SQL', () => {
    assert.strictEqual(isSqlString(sentence), true);
    assert.strictEqual(isSqlString(sentence, 2), true);
    assert.strictEqual(isSqlString(sentence, 3), false);
    assert.strictEqual(isSqlString('SELECT 1', 50), true);
    assert.strictEqual(detectSqlRegions(`const m = "${sentence}";`, 'typescript', 3).length, 0);
  });

  it('requires a statement keyword and a minimum length for scoring', () => {
    assert.strictEqual(isSqlString('this is not null or in all of them', 1), false);
    assert.strictEqual(isSqlString('x SELECT y', 1), false);
    assert.ok('x SELECT y'.length < MIN_SQL_STRING_LENGTH);
    assert.strictEqual(isSqlString('filter the rows; then SELECT them', 1), true);
  });

  it('rejects pipe-delimited lists but keeps SQL concatenation', () => {
    assert.strictEqual(isSqlString('id|select|from|where|delete|update'), false);
    assert.strictEqual(isSqlString("name: first || ' ' || last, SELECT it FROM users"), true);
  });
});

describe('findSqlRegionAtOffset', () => {
  const source = 'const a = "SELECT 1 FROM a"; const b = "SELECT 2 FROM b";';
  const regions = detectSqlRegions(source, 'typescript');

  it('includes both edges of the string content', () => {
    const [first, second] = regions;
    assert.strictEqual(findSqlRegionAtOffset(regions, first.startOffset), first);
    assert.strictEqual(findSqlRegionAtOffset(regions, first.endOffset), first);
    assert.strictEqual(findSqlRegionAtOffset(regions, second.startOffset + 3), second);
  });

  it('returns nothing outside regions', () => {
    assert.strictEqual(findSqlRegionAtOffset(regions, 0), undefined);
    assert.strictEqual(findSqlRegionAtOffset(regions, regions[0].startOffset - 1), undefined);
    assert.strictEqual(findSqlRegionAtOffset(regions, regions[0].endOffset + 1), undefined);
    assert.strictEqual(findSqlRegionAtOffset(regions, source.length), undefined);
    assert.strictEqual(findSqlRegionAtOffset([], 5), undefined);
  });
});

describe('Interpolation scanning', () => {
  it('finds the end of expressions with nested braces, strings, templates and comments', () => {
    const end = (text: string, languageId?: string, width?: number) => text.slice(0, interpolationEnd(text, 0, width, languageId));
    assert.strictEqual(end('a} rest'), 'a}');
    assert.strictEqual(end('fn({ a: { b: 1 } })} rest'), 'fn({ a: { b: 1 } })}');
    assert.strictEqual(end('"}" + \'}\'} rest'), '"}" + \'}\'}');
    assert.strictEqual(end('`${x} }`} rest'), '`${x} }`}');
    assert.strictEqual(end('a /* } */ + b} rest'), 'a /* } */ + b}');
    assert.strictEqual(end('a // }\n} rest'), 'a // }\n}');
    assert.strictEqual(end('"\\"}"} rest'), '"\\"}"}');
    assert.strictEqual(end('x}} rest', 'csharp', 2), 'x}}');
    assert.strictEqual(end('new { A = 1 }}} rest', 'csharp', 2), 'new { A = 1 }}}');
    assert.strictEqual(end('a // b} rest', 'python'), 'a // b}');
  });

  it('returns -1 for unterminated expressions', () => {
    for (const text of ['a + b', '"}', '{ a }', 'a /* }', 'a // }']) {
      assert.strictEqual(interpolationEnd(text, 0), -1, text);
    }
  });

  it('passes each expression verbatim to the callback and keeps the rest untouched', () => {
    const seen: string[] = [];
    const literal = extractStrings('const q = `a ${x} b \\${not} c ${fn({ y })} d`;', 'typescript')[0];
    const result = transformInterpolations(literal, 'typescript', expression => { seen.push(expression); return '?'; });
    assert.deepStrictEqual(seen, ['${x}', '${fn({ y })}']);
    assert.strictEqual(result, 'a ? b \\${not} c ? d');
  });

  it('leaves non-interpolated literals and unterminated interpolations unchanged', () => {
    const plain = extractStrings('q = "a {x} b"', 'python')[0];
    assert.strictEqual(transformInterpolations(plain, 'python', () => '?'), 'a {x} b');
    const broken = { contentStart: 0, contentEnd: 8, content: 'a ${x b', type: 'template' as const, interpolationWidth: 1 };
    assert.strictEqual(transformInterpolations(broken, 'typescript', () => '?'), 'a ${x b');
  });
});

describe('Keyword patterns', () => {
  it('recognises statement starts after whitespace and SQL line comments', () => {
    assert.strictEqual(matchesSqlStatementStart('  \n\t select 1'), true);
    assert.strictEqual(matchesSqlStatementStart('-- note\n  -- more\nINSERT INTO t VALUES (1)'), true);
    assert.strictEqual(matchesSqlStatementStart('-- only a comment'), false);
    assert.strictEqual(matchesSqlStatementStart('selection of items'), false);
    assert.strictEqual(matchesSqlStatementStart('FROM users'), false);
    assert.strictEqual(matchesSqlStatementStart(''), false);
    for (const keyword of SQL_STATEMENT_KEYWORDS) {
      assert.strictEqual(matchesSqlStatementStart(`${keyword.toLowerCase()} x`), true, keyword);
    }
  });

  it('handles very long comment prefixes without catastrophic backtracking', () => {
    assert.strictEqual(matchesSqlStatementStart('-- x\n'.repeat(5000) + ' '.repeat(5000) + 'SELECT 1'), true);
    assert.strictEqual(matchesSqlStatementStart(' '.repeat(100000) + 'x'), false);
  });

  it('builds whole-word, case-insensitive, global keyword patterns', () => {
    const pattern = buildKeywordPattern(['FROM', 'IN']);
    assert.deepStrictEqual('from FROMAGE in INNER In'.match(pattern), ['from', 'in', 'In']);
    assert.ok(pattern.global && pattern.ignoreCase);
    assert.strictEqual('select x from y'.match(ALL_KEYWORDS_PATTERN)?.length, 2);
    assert.strictEqual(new Set(ALL_SQL_KEYWORDS).size >= 80, true);
  });
});

describe('statement-keyword false positives', () => {
  const ui = [
    'delete', 'update', 'Delete', 'DELETE', 'UPDATE', 'Create account', 'Delete item?', 'Select all items',
    'Select an option', 'Set as default', 'Update failed. Try again', 'Update: new version available',
    'Update 3 items', "Delete user's data", 'Begin', 'commit', 'Set password', 'Select a file, then continue',
  ];
  for (const text of ui) {
    it(`does not treat UI text ${JSON.stringify(text)} as SQL`, () => {
      assert.strictEqual(isSqlString(text), false);
    });
  }

  const sql = [
    'SELECT 1', 'SELECT 1+1', 'SELECT NOW()', 'SELECT @@VERSION', 'select id, name from users',
    'delete from sessions', 'update users set name = $1', 'insert into t values (1)', 'create index ix on t(a)',
    'COMMIT', 'ROLLBACK', 'BEGIN TRANSACTION', 'EXEC MyProc', 'EXEC sp_who', 'exec dbo.proc @a = 1',
    'CALL p()', 'DECLARE @x INT', 'SET NOCOUNT ON', 'GRANT SELECT ON t TO u', 'select :id', '-- c\nSELECT 1',
    'select id\\nfrom users',
  ];
  for (const text of sql) {
    it(`still detects ${JSON.stringify(text)}`, () => {
      assert.strictEqual(isSqlString(text), true);
    });
  }

  it('treats a lone keyword followed by whitespace as a statement being typed', () => {
    assert.strictEqual(isSqlString('UPDATE '), true);
    assert.strictEqual(isSqlString('select '), true);
    assert.strictEqual(isSqlString('UPDATE'), false);
  });

  it('ignores UI strings in host code', () => {
    const code = "const a = 'Delete item?'; const t = { type: 'UPDATE' }; const q = 'DELETE FROM t WHERE id = ?';";
    assert.deepStrictEqual(detectSqlRegions(code, 'typescript').map(r => r.sqlText), ['DELETE FROM t WHERE id = ?']);
  });
});
