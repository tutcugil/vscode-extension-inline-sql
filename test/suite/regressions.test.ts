import * as assert from 'assert';
import { extractStrings } from '../../src/detection/stringExtractor';
import { detectSqlRegions } from '../../src/detection/sqlDetector';
import { formatLiteral } from '../../src/formatting/formatLiteral';

const options = { tabWidth: 2, keywordCase: 'upper', language: 'sql' } as const;
const sqlTexts = (source: string, languageId: string) => detectSqlRegions(source, languageId).map(r => r.sqlText);

describe('Audit regressions: JSX and regex literals', () => {
  it('does not treat a JSX closing tag as the start of a regex literal', () => {
    const source = 'const a = <div></div>;\nconst q = "SELECT * FROM users";\nconst b = <p></p>;';
    assert.deepStrictEqual(sqlTexts(source, 'typescriptreact'), ['SELECT * FROM users']);
    assert.deepStrictEqual(sqlTexts(source, 'javascriptreact'), ['SELECT * FROM users']);
  });

  it('does not treat a self-closing JSX tag after an expression as a regex literal', () => {
    const source = 'const a = <Foo bar={x} />;\nconst q = "SELECT * FROM users";\nconst b = <p/>;';
    assert.deepStrictEqual(sqlTexts(source, 'typescriptreact'), ['SELECT * FROM users']);
  });

  it('finds SQL in JSX attributes that share a line with closing tags', () => {
    const source = 'const a = <a href="/x"></a>; const b = <Query sql="SELECT id FROM users" />;';
    assert.deepStrictEqual(sqlTexts(source, 'typescriptreact'), ['SELECT id FROM users']);
  });

  it('never lets an unterminated regex candidate swallow following lines', () => {
    const source = 'const half = total /\n  2;\nconst q = "SELECT * FROM users";\nconst other = 4 / 2;';
    assert.deepStrictEqual(sqlTexts('const x = (\n' + source + ')', 'typescript'), ['SELECT * FROM users']);
    assert.deepStrictEqual(sqlTexts('const r = [1, 2].map(n => n) + /\nconst q = "SELECT 1 FROM dual";', 'javascript'), ['SELECT 1 FROM dual']);
  });

  it('still skips real regex literals, including quotes and slashes inside character classes', () => {
    const source = [
      'const a = /"SELECT * FROM regex"/.test(x);',
      'const b = x.replace(/["\'/]/g, "");',
      'const c = /[/"]SELECT 1 FROM cls/;',
      'const q = "SELECT * FROM users";',
    ].join('\n');
    assert.deepStrictEqual(sqlTexts(source, 'typescript'), ['SELECT * FROM users']);
  });

  it('still reads strings on lines that use division', () => {
    const source = 'const r = (a + b) / 2 > 1 ? x : y / z; const q = "SELECT * FROM users"; // a/b';
    assert.deepStrictEqual(sqlTexts(source, 'typescript'), ['SELECT * FROM users']);
  });
});

describe('Audit regressions: Python format specs', () => {
  it('does not treat "#" in an f-string format spec as a comment', () => {
    const source = 'q = f"SELECT * FROM t WHERE c = {x:#x}"\nz = "SELECT 1 FROM b"';
    const literals = extractStrings(source, 'python');
    assert.deepStrictEqual(literals.map(l => l.content), ['SELECT * FROM t WHERE c = {x:#x}', 'SELECT 1 FROM b']);
    assert.deepStrictEqual(sqlTexts(source, 'python'), ['SELECT * FROM t WHERE c = __P__', 'SELECT 1 FROM b']);
  });

  it('handles "#" specs with nested fields and colons inside brackets', () => {
    const source = 'q = f"SELECT {d[1:2]} FROM t WHERE c = {value:{width}#x} AND d = {(lambda v: v)(1):#o}"';
    assert.deepStrictEqual(sqlTexts(source, 'python'), ['SELECT __P__ FROM t WHERE c = __P__ AND d = __P__']);
  });

  it('preserves "#" format specs when formatting', () => {
    const literal = extractStrings('q = f"select a from t where c = {x:#06x}"', 'python')[0];
    assert.ok(formatLiteral(literal, 'python', options).includes('{x:#06x}'));
  });

  it('still treats "#" before the format spec as a comment in multi-line expressions', () => {
    const source = 'q = f"""SELECT {\n    value  # } not the end\n} FROM t"""';
    assert.deepStrictEqual(sqlTexts(source, 'python'), ['SELECT __P__ FROM t']);
  });
});

describe('Audit regressions: Java text block formatting', () => {
  const source = 'class A {\n    String q = """\n        select id, name from users where id = 1\n        """;\n}';
  const formatSource = (text: string): string => {
    const literal = extractStrings(text, 'java')[0];
    // The provider derives baseIndent from the line where the content starts.
    const baseIndent = text.slice(text.lastIndexOf('\n', literal.contentStart - 1) + 1).match(/^[\t ]*/)![0];
    return text.slice(0, literal.contentStart) + formatLiteral(literal, 'java', options, baseIndent) + text.slice(literal.contentEnd);
  };

  it('keeps the first line of a text block at the block indentation', () => {
    const lines = formatSource(source).split('\n');
    assert.strictEqual(lines[2], '        SELECT');
    assert.strictEqual(lines[3], '          id,');
    assert.strictEqual(lines[lines.length - 2], '        """;');
    // Every content line keeps at least the closing delimiter indentation, so Java strips the same margin.
    for (const line of lines.slice(2, -1)) { assert.ok(line.startsWith('        '), JSON.stringify(line)); }
  });

  it('is idempotent instead of indenting further on every run', () => {
    const once = formatSource(source);
    assert.strictEqual(formatSource(once), once);
  });

  it('handles tab-indented text blocks and a closing delimiter on the last content line', () => {
    const text = 'class A {\n\tString q = """\n\t\tselect id from users""";\n}';
    assert.strictEqual(formatSource(text), 'class A {\n\tString q = """\n\t\tSELECT\n\t\t  id\n\t\tFROM\n\t\t  users""";\n}');
  });
});

describe('Audit regressions: multi-line formatting whitespace', () => {
  it('does not add trailing whitespace on blank lines between statements', () => {
    const literal = extractStrings('  const q = `select a from t; delete from x where a = ${a};`;', 'typescript')[0];
    const result = formatLiteral(literal, 'typescript', options, '  ');
    assert.ok(result.includes('\n\n'), result);
    for (const line of result.split('\n')) { assert.strictEqual(line, line.trimEnd()); }
    assert.ok(result.includes('${a}'));
  });
});

describe('Known issues: regex literals inside interpolations', () => {
  it('does not read quotes inside a regex literal as a string start', () => {
    const code = 'const q = `SELECT * FROM users WHERE name = \'${name.replace(/\'/g, "")}\' AND id = ${id}`;';
    const [region] = detectSqlRegions(code, 'typescript');
    assert.strictEqual(region.sqlText, "SELECT * FROM users WHERE name = '__P__' AND id = __P__");
  });

  it('still treats division inside an interpolation as division', () => {
    const code = 'const q = `SELECT * FROM t LIMIT ${total / 2} OFFSET ${page / size}`;';
    const [region] = detectSqlRegions(code, 'typescript');
    assert.strictEqual(region.sqlText, 'SELECT * FROM t LIMIT __P__ OFFSET __P__');
  });
});
