import * as assert from 'assert';
import { createVscodeStub, loadWithVscode, FakeDocument, VscodeStub } from '../helpers/vscodeStub';

type Module = typeof import('../../src/configuration');
type Document = Parameters<Module['documentSqlRegions']>[0];

describe('Detection configuration', () => {
  let host: VscodeStub;
  let configuration: Module;
  const regions = (text: string, languageId = 'typescript') =>
    configuration.documentSqlRegions(new FakeDocument(text, languageId) as unknown as Document);

  beforeEach(() => {
    host = createVscodeStub();
    configuration = loadWithVscode<Module>(host.vscode, 'configuration');
  });

  it('detects SQL in all supported languages by default', () => {
    assert.deepStrictEqual([...configuration.SUPPORTED_LANGUAGES].sort(),
      ['csharp', 'java', 'javascript', 'javascriptreact', 'python', 'typescript', 'typescriptreact']);
    for (const languageId of configuration.SUPPORTED_LANGUAGES) {
      assert.strictEqual(regions('q = "SELECT id FROM users"', languageId).length, 1, languageId);
    }
  });

  it('returns nothing for languages that are not enabled', () => {
    assert.deepStrictEqual(regions('SELECT id FROM users -- "SELECT 1 FROM t"', 'sql'), []);
    host.settings.languages = ['python'];
    assert.deepStrictEqual(regions('const q = "SELECT id FROM users";'), []);
    assert.strictEqual(regions('q = "SELECT id FROM users"', 'python').length, 1);
    host.settings.languages = [];
    assert.deepStrictEqual(regions('q = "SELECT id FROM users"', 'python'), []);
  });

  it('ignores malformed inlineSql.languages values instead of throwing', () => {
    for (const value of ['typescript', 42, { typescript: true }, null]) {
      host.settings.languages = value;
      assert.deepStrictEqual(regions('const q = "SELECT id FROM users";'), []);
    }
  });

  it('enabling an unsupported language does not produce regions', () => {
    host.settings.languages = ['ruby'];
    assert.deepStrictEqual(regions('q = "SELECT id FROM users"', 'ruby'), []);
  });

  it('applies detection.minKeywords to keyword scoring', () => {
    const text = 'const m = "Please SELECT one option FROM the list";';
    assert.strictEqual(regions(text).length, 1);
    host.settings['detection.minKeywords'] = 3;
    assert.strictEqual(regions(text).length, 0);
    host.settings['detection.minKeywords'] = 1;
    assert.strictEqual(regions('const m = "Please SELECT one option today";').length, 1);
  });

  it('sanitises invalid minKeywords values', () => {
    const text = 'const m = "Please SELECT one option FROM the list";';
    for (const value of [0, -3, 2.9, Number.NaN, Number.POSITIVE_INFINITY, '5', null]) {
      host.settings['detection.minKeywords'] = value;
      assert.strictEqual(regions(text).length, 1, String(value));
    }
  });

  it('reads settings scoped to the document resource', () => {
    const document = new FakeDocument('const q = "SELECT id FROM users";');
    configuration.documentSqlRegions(document as unknown as Document);
    assert.deepStrictEqual(host.configurationScopes, [document.uri]);
  });

  it('returns offsets that address the string content in the document', () => {
    const text = 'const a = 1;\r\nconst q = `SELECT id\r\n  FROM users`;';
    const [region] = regions(text);
    assert.strictEqual(text.slice(region.startOffset, region.endOffset), 'SELECT id\r\n  FROM users');
    assert.strictEqual(region.languageId, 'typescript');
  });
});
