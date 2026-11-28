import * as assert from 'assert';
import { createVscodeStub, loadWithVscode, FakeDocument, VscodeStub } from '../helpers/vscodeStub';
import type { SchemaInfo } from '../../src/types';

type Module = typeof import('../../src/completion/sqlCompletionProvider');
type Keywords = typeof import('../../src/completion/sqlKeywords');
type Provider = InstanceType<Module['SqlCompletionProvider']>;
type Args = Parameters<Provider['provideCompletionItems']>;
interface Item { label: string; kind: number; detail?: string; sortText?: string; insertText?: { value: string } }

const schema: SchemaInfo = {
  lastUpdated: 0,
  tables: [
    { name: 'users', schema: 'public', columns: [{ name: 'id', dataType: 'integer', nullable: false }, { name: 'email', dataType: 'text', nullable: true }] },
    { name: 'Orders', columns: [{ name: 'total', dataType: 'numeric', nullable: false }] },
    { name: 'audit', columns: [{ name: 'entry', dataType: 'json', nullable: true }] },
  ],
};

describe('SQL completion provider', () => {
  let host: VscodeStub;
  let completion: Module;
  let keywords: Keywords;
  let Kind: VscodeStub['vscode']['CompletionItemKind'];

  beforeEach(() => {
    host = createVscodeStub();
    completion = loadWithVscode<Module>(host.vscode, 'completion/sqlCompletionProvider');
    keywords = loadWithVscode<Keywords>(host.vscode, 'completion/sqlKeywords');
    Kind = host.vscode.CompletionItemKind;
  });

  /** Completes at the `|` marker in `source`. */
  async function complete(source: string, options: { languageId?: string; provider?: Provider; cancelled?: boolean } = {}): Promise<Item[] | undefined> {
    const offset = source.indexOf('|');
    const document = new FakeDocument(source.replace('|', ''), options.languageId ?? 'typescript');
    const provider = options.provider ?? new completion.SqlCompletionProvider(() => schema);
    const token = { isCancellationRequested: options.cancelled ?? false };
    return await provider.provideCompletionItems(
      document as unknown as Args[0], document.positionAt(offset) as unknown as Args[1], token as Args[2], {} as Args[3],
    ) as unknown as Item[] | undefined;
  }
  const schemaLabels = (items: Item[] | undefined) =>
    (items ?? []).filter(i => i.kind === Kind.Struct || i.kind === Kind.Field).map(i => i.label);

  describe('keywords', () => {
    it('offers statement, clause, join, function and type keywords with unique labels', () => {
      const items = keywords.buildCompletionItems() as unknown as Item[];
      const labels = items.map(i => i.label);
      for (const label of ['SELECT', 'INSERT INTO', 'WHERE', 'ORDER BY', 'LEFT JOIN', 'COUNT', 'COALESCE', 'VARCHAR', 'UNIQUEIDENTIFIER']) {
        assert.ok(labels.includes(label), label);
      }
      assert.strictEqual(new Set(labels).size, labels.length);
      assert.ok(items.every(i => typeof i.detail === 'string' && i.detail.length > 0));
    });

    it('sorts keywords before functions before types and attaches snippets', () => {
      const items = keywords.buildCompletionItems() as unknown as Item[];
      const by = (label: string) => items.find(i => i.label === label)!;
      assert.strictEqual(by('SELECT').sortText, '0SELECT');
      assert.strictEqual(by('SELECT').insertText?.value, 'SELECT $1 FROM $2');
      assert.strictEqual(by('BETWEEN').insertText?.value, 'BETWEEN $1 AND $2');
      assert.strictEqual(by('WHERE').insertText, undefined);
      assert.strictEqual(by('COUNT').sortText?.[0], '1');
      assert.strictEqual(by('VARCHAR').sortText?.[0], '2');
      assert.strictEqual(by('SELECT').kind, Kind.Keyword);
      assert.strictEqual(by('COUNT').kind, Kind.Function);
      assert.strictEqual(by('VARCHAR').kind, Kind.TypeParameter);
    });

    it('returns keywords inside SQL strings in every host language', async () => {
      const cases: Array<[string, string]> = [
        ['typescript', 'const q = `SELECT id FROM users WH|`;'],
        ['javascript', "const q = 'SELECT id FROM users WH|';"],
        ['typescriptreact', 'const q = "SELECT id FROM users WH|";'],
        ['javascriptreact', 'const q = "SELECT id FROM users WH|";'],
        ['python', 'q = """SELECT id FROM users WH|"""'],
        ['java', 'String q = "SELECT id FROM users WH|";'],
        ['csharp', 'var q = @"SELECT id FROM users WH|";'],
      ];
      for (const [languageId, source] of cases) {
        const items = await complete(source, { languageId });
        assert.ok(items?.some(i => i.label === 'WHERE'), languageId);
        assert.deepStrictEqual(schemaLabels(items), [], languageId);
      }
    });

    it('returns nothing outside SQL strings so other providers are not disturbed', async () => {
      assert.strictEqual(await complete('const a = 1; | const q = "SELECT id FROM users";'), undefined);
      assert.strictEqual(await complete('const s = "hello |world"; const q = "SELECT id FROM users";'), undefined);
      assert.strictEqual(await complete('SELECT id FROM |', { languageId: 'sql' }), undefined);
    });

    it('works without a schema provider and with providers that have no schema yet', async () => {
      for (const provider of [new completion.SqlCompletionProvider(), new completion.SqlCompletionProvider(() => undefined), new completion.SqlCompletionProvider(async () => undefined)]) {
        const items = await complete('const q = "SELECT * FROM |";', { provider });
        assert.ok(items && items.length > 50);
        assert.deepStrictEqual(schemaLabels(items), []);
      }
    });
  });

  describe('schema-aware completions', () => {
    it('suggests tables after FROM, JOIN, INTO, UPDATE and TABLE', async () => {
      for (const prefix of ['SELECT * FROM |', 'SELECT * FROM users u JOIN |', 'INSERT INTO |', 'UPDATE |', 'ALTER TABLE |', 'select * from\n   |']) {
        const items = await complete('const q = `' + prefix + '`;');
        assert.deepStrictEqual(schemaLabels(items), ['users', 'Orders', 'audit'], prefix);
      }
    });

    it('describes tables with their schema and column count and ranks them first', async () => {
      const items = await complete('const q = "SELECT * FROM |";');
      const users = items!.find(i => i.label === 'users')!;
      assert.strictEqual(users.kind, Kind.Struct);
      assert.strictEqual(users.detail, 'Table (public) — 2 columns');
      assert.strictEqual(users.sortText, '0users');
      assert.strictEqual(items!.find(i => i.label === 'Orders')!.detail, 'Table — 1 columns');
    });

    it('suggests the columns of the table before a dot, case-insensitively', async () => {
      assert.deepStrictEqual(schemaLabels(await complete('const q = "SELECT users.| FROM users";')), ['id', 'email']);
      assert.deepStrictEqual(schemaLabels(await complete('const q = "SELECT * FROM orders WHERE ORDERS.|";')), ['total']);
    });

    it('describes columns with type and nullability', async () => {
      const items = await complete('const q = "SELECT users.| FROM users";');
      assert.strictEqual(items!.find(i => i.label === 'id')!.detail, 'integer');
      assert.strictEqual(items!.find(i => i.label === 'email')!.detail, 'text (nullable)');
      assert.strictEqual(items!.find(i => i.label === 'email')!.kind, Kind.Field);
    });

    it('suggests no columns for unknown tables or aliases before a dot', async () => {
      assert.deepStrictEqual(schemaLabels(await complete('const q = "SELECT u.| FROM users u";')), []);
      assert.deepStrictEqual(schemaLabels(await complete('const q = "SELECT missing.| FROM users";')), []);
    });

    it('suggests columns of the tables referenced so far after column clauses', async () => {
      for (const clause of ['WHERE', 'AND', 'OR', 'ON', 'ORDER BY', 'GROUP BY', 'HAVING']) {
        const items = await complete('const q = `SELECT * FROM users JOIN Orders ON 1 = 1 ' + (clause === 'ON' ? 'JOIN audit ON' : clause) + ' |`;');
        assert.deepStrictEqual(schemaLabels(items).slice(0, 3), ['id', 'email', 'total'], clause);
      }
      assert.deepStrictEqual(schemaLabels(await complete('const q = "UPDATE users SET |";')), ['id', 'email']);
    });

    it('suggests no schema items after SELECT before any table is known, or in general positions', async () => {
      assert.deepStrictEqual(schemaLabels(await complete('const q = "SELECT | FROM users";')), []);
      assert.deepStrictEqual(schemaLabels(await complete('const q = "SELECT id FROM users u|";')), []);
    });

    it('only considers SQL before the cursor in the current string', async () => {
      const source = 'const a = "SELECT * FROM audit"; const q = "SELECT * FROM users WHERE |";';
      assert.deepStrictEqual(schemaLabels(await complete(source)), ['id', 'email']);
    });

    it('returns nothing when the request is cancelled while the schema loads', async () => {
      assert.strictEqual(await complete('const q = "SELECT * FROM |";', { cancelled: true }), undefined);
    });

    it('asks for the schema once per request and does not mutate the shared keyword list', async () => {
      let calls = 0;
      const provider = new completion.SqlCompletionProvider(() => { calls++; return schema; });
      const first = await complete('const q = "SELECT * FROM |";', { provider });
      const second = await complete('const q = "SELECT * FROM users WH|";', { provider });
      assert.strictEqual(calls, 2);
      assert.strictEqual(first!.length - second!.length, 3);
    });
  });

  describe('getCompletionContext', () => {
    it('classifies table, column and general positions', () => {
      const context = completion.getCompletionContext;
      assert.strictEqual(context('select * from '), 'table');
      assert.strictEqual(context('SELECT * FROM users u INNER JOIN\n\t'), 'table');
      assert.strictEqual(context('SELECT u.'), 'column');
      assert.strictEqual(context('SELECT '), 'column');
      assert.strictEqual(context('SELECT * FROM t ORDER BY '), 'column');
      assert.strictEqual(context('SELECT * FROM users'), 'general');
      assert.strictEqual(context('SELECT * FROM t WHERE transform'), 'general');
      assert.strictEqual(context(''), 'general');
    });
  });
});
