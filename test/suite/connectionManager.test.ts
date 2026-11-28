import * as assert from 'assert';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createVscodeStub, loadWithVscode, VscodeStub } from '../helpers/vscodeStub';
import { SchemaCache } from '../../src/db/schemaCache';
import type { DbConnectionConfig, SchemaInfo } from '../../src/types';

type Module = typeof import('../../src/db/connectionManager');
type Manager = InstanceType<Module['ConnectionManager']>;

const ENV = 'INLINE_SQL_TEST_DB_PASSWORD';
const schemaOf = (...tables: string[]): SchemaInfo => ({ tables: tables.map(name => ({ name, columns: [] })), lastUpdated: Date.now() });

/** Records what the fake drivers received; shared through globalThis because drivers load from disk. */
interface DriverLog { configs: Array<Record<string, unknown>>; queries: Array<{ sql: string; params?: unknown[] }>; closed: number; failConnect?: string }
const driverLog = (): DriverLog => (globalThis as unknown as { __inlineSqlDriverLog: DriverLog }).__inlineSqlDriverLog;

const FAKE_DRIVERS: Record<string, string> = {
  'pg/index.js': `
    const log = () => globalThis.__inlineSqlDriverLog;
    exports.Client = class {
      constructor(config) { log().configs.push(config); }
      async connect() { if (log().failConnect) { throw new Error(log().failConnect); } }
      async query(sql) { log().queries.push({ sql }); return { rows: [{ table_schema: 'public', table_name: 'users', column_name: 'id', data_type: 'integer', is_nullable: 'NO' }] }; }
      async end() { log().closed++; }
    };`,
  'mysql2/promise.js': `
    const log = () => globalThis.__inlineSqlDriverLog;
    exports.createConnection = async config => {
      log().configs.push(config);
      return {
        async execute(sql, params) { log().queries.push({ sql, params }); return [[{ TABLE_SCHEMA: 'shop', TABLE_NAME: 'orders', COLUMN_NAME: 'total', DATA_TYPE: 'decimal', IS_NULLABLE: 'YES' }]]; },
        async end() { log().closed++; },
      };
    };`,
  'mssql/index.js': `
    const log = () => globalThis.__inlineSqlDriverLog;
    exports.ConnectionPool = class {
      constructor(config) { log().configs.push(config); }
      async connect() { if (log().failConnect) { throw new Error(log().failConnect); } }
      request() { return { query: async sql => { log().queries.push({ sql }); return { recordset: [{ table_schema: 'dbo', table_name: 'Accounts', column_name: 'Id', data_type: 'int', is_nullable: false }] }; } }; }
      async close() { log().closed++; }
    };`,
};

describe('Connection manager', () => {
  let host: VscodeStub;
  let db: Module;
  let manager: Manager;
  let workspace: string;
  const realNow = Date.now;

  before(() => {
    workspace = mkdtempSync(join(tmpdir(), 'inline-sql-drivers-'));
    for (const [file, source] of Object.entries(FAKE_DRIVERS)) {
      const target = join(workspace, 'node_modules', file);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, source);
    }
  });
  after(() => rmSync(workspace, { recursive: true, force: true }));

  beforeEach(() => {
    host = createVscodeStub();
    db = loadWithVscode<Module>(host.vscode, 'db/connectionManager');
    (globalThis as unknown as { __inlineSqlDriverLog: DriverLog }).__inlineSqlDriverLog = { configs: [], queries: [], closed: 0 };
    delete process.env[ENV];
  });
  afterEach(() => {
    manager?.dispose();
    Date.now = realNow;
    delete process.env[ENV];
    delete (globalThis as unknown as { __inlineSqlDriverLog?: DriverLog }).__inlineSqlDriverLog;
  });

  function configure(connection: Record<string, unknown> = {}): Manager {
    host.settings.connections = [{ name: 'main', driver: 'postgres', host: 'db.internal', database: 'app', ...connection }];
    host.settings.activeConnection = 'main';
    manager = new db.ConnectionManager();
    return manager;
  }
  /** Replaces the network fetch and counts calls. */
  function stubFetch(target: Manager, implementation: () => Promise<SchemaInfo | undefined>): { calls: number } {
    const counter = { calls: 0 };
    Object.assign(target, { fetchSchema: () => { counter.calls++; return implementation(); } });
    return counter;
  }
  const allMessages = () => [...host.messages.error, ...host.messages.warning, ...host.messages.info].join('\n');

  describe('active connection selection', () => {
    it('returns nothing without an active connection or when the name does not match', () => {
      configure();
      host.settings.activeConnection = '';
      assert.strictEqual(manager.getActiveConnectionConfig(), undefined);
      host.settings.activeConnection = 'other';
      assert.strictEqual(manager.getActiveConnectionConfig(), undefined);
      host.settings.activeConnection = 'main';
      assert.strictEqual(manager.getActiveConnectionConfig()?.host, 'db.internal');
    });

    it('rejects unknown drivers and non-string credentials', () => {
      for (const override of [{ driver: 'oracle' }, { user: 1 }, { password: 123 }, { passwordEnv: 5 }, { host: '' }, { database: '' }]) {
        configure(override);
        assert.strictEqual(manager.getActiveConnectionConfig(), undefined, JSON.stringify(override));
        manager.dispose();
      }
    });

    it('accepts host names, IPv4 and bracketed IPv6 addresses', () => {
      for (const hostName of ['localhost', 'db-1.example.com', '10.0.0.5', '[::1]']) {
        configure({ host: hostName });
        assert.strictEqual(manager.getActiveConnectionConfig()?.host, hostName);
        manager.dispose();
      }
      assert.deepStrictEqual(host.messages.error, []);
    });

    it('rejects hosts that could smuggle a URL, path or options', () => {
      for (const hostName of ['db.internal/../x', 'user:pw@db', 'db internal', 'db;rm', 'db?ssl=0']) {
        configure({ host: hostName });
        assert.strictEqual(manager.getActiveConnectionConfig(), undefined, hostName);
        manager.dispose();
      }
      assert.strictEqual(host.messages.error.length, 5);
    });

    it('rejects ports outside 1-65535 and non-integer ports', () => {
      for (const port of [0, -1, 65536, 1.5, '5432']) {
        configure({ port });
        assert.strictEqual(manager.getActiveConnectionConfig(), undefined, String(port));
        manager.dispose();
      }
      configure({ port: 5433 });
      assert.strictEqual(manager.getActiveConnectionConfig()?.port, 5433);
    });

    it('reports an invalid host or port once per configuration instead of on every request', async () => {
      configure({ host: 'bad host' });
      for (let i = 0; i < 5; i++) { assert.strictEqual(await manager.getSchema(), undefined); }
      assert.strictEqual(host.messages.error.length, 1);

      // A configuration change is a new chance to report.
      host.changeConfiguration('inlineSql.connections');
      await manager.getSchema();
      await manager.getSchema();
      assert.strictEqual(host.messages.error.length, 2);
    });
  });

  describe('passwords', () => {
    it('uses a plaintext password but warns once without revealing it', () => {
      configure({ password: 'plain-secret' });
      assert.strictEqual(manager.getActiveConnectionConfig()?.password, 'plain-secret');
      manager.getActiveConnectionConfig();
      assert.strictEqual(host.messages.warning.length, 1);
      assert.match(host.messages.warning[0], /passwordEnv/);
      assert.ok(!allMessages().includes('plain-secret'));
    });

    it('reads the password from the passwordEnv variable without warning', () => {
      process.env[ENV] = 'env-secret';
      configure({ passwordEnv: ENV });
      const active = manager.getActiveConnectionConfig();
      assert.strictEqual(active?.password, 'env-secret');
      assert.deepStrictEqual(host.messages.warning, []);
    });

    it('prefers passwordEnv over a plaintext password', () => {
      process.env[ENV] = 'env-secret';
      configure({ password: 'plain-secret', passwordEnv: ENV });
      assert.strictEqual(manager.getActiveConnectionConfig()?.password, 'env-secret');
    });

    it('does not connect or fall back to the plaintext password when the variable is unset', async () => {
      configure({ password: 'plain-secret', passwordEnv: ENV });
      const fetch = stubFetch(manager, async () => schemaOf('users'));
      assert.strictEqual(manager.getActiveConnectionConfig(), undefined);
      assert.strictEqual(await manager.getSchema(), undefined);
      assert.strictEqual(fetch.calls, 0);
    });

    it('accepts an empty password from the environment', () => {
      process.env[ENV] = '';
      configure({ passwordEnv: ENV });
      assert.strictEqual(manager.getActiveConnectionConfig()?.password, '');
    });

    it('rejects passwordEnv values that are not plain variable names', () => {
      for (const name of ['', 'MY-VAR', '1VAR', 'A B', '__proto__.x', '$(whoami)']) {
        configure({ passwordEnv: name });
        assert.strictEqual(manager.getActiveConnectionConfig(), undefined, name);
        manager.dispose();
      }
    });

    it('does not mutate the stored settings object when resolving the password', () => {
      process.env[ENV] = 'env-secret';
      configure({ passwordEnv: ENV });
      manager.getActiveConnectionConfig();
      assert.strictEqual((host.settings.connections as DbConnectionConfig[])[0].password, undefined);
    });

    it('never puts the password in user-facing messages or console output when the driver fails', async () => {
      process.env[ENV] = 'env-secret';
      configure({ passwordEnv: ENV });
      host.vscode.workspace.workspaceFolders = [{ uri: { scheme: 'file', fsPath: workspace } }];
      driverLog().failConnect = 'connect failed for postgres://app:env-secret@db.internal/app';
      const logged: unknown[] = [];
      const original = { error: console.error, log: console.log, warn: console.warn };
      console.error = console.log = console.warn = (...args: unknown[]) => { logged.push(...args); };
      try {
        assert.strictEqual(await manager.getSchema(), undefined);
      } finally {
        Object.assign(console, original);
      }
      assert.strictEqual(driverLog().configs[0].password, 'env-secret');
      assert.strictEqual(host.messages.error.length, 1);
      assert.ok(!allMessages().includes('env-secret'));
      assert.ok(!logged.map(String).join('\n').includes('env-secret'));
      assert.strictEqual(driverLog().closed, 1);
    });
  });

  describe('workspace trust and driver loading', () => {
    const connection: DbConnectionConfig = { name: 'main', driver: 'postgres', host: 'db.internal', database: 'app' };
    type Internals = Record<'fetchPostgresSchema' | 'fetchMysqlSchema' | 'fetchMssqlSchema', (config: DbConnectionConfig) => Promise<SchemaInfo>>;

    it('refuses to load any driver in an untrusted workspace, even when called directly', async () => {
      configure();
      host.vscode.workspace.workspaceFolders = [{ uri: { scheme: 'file', fsPath: workspace } }];
      host.vscode.workspace.isTrusted = false;
      const internals = manager as unknown as Internals;
      for (const method of ['fetchPostgresSchema', 'fetchMysqlSchema', 'fetchMssqlSchema'] as const) {
        await assert.rejects(() => internals[method](connection), /trusted workspace/);
      }
      assert.deepStrictEqual(driverLog().configs, []);
    });

    it('does not use cached schemas or the refresh command in an untrusted workspace', async () => {
      configure();
      const fetch = stubFetch(manager, async () => schemaOf('users'));
      assert.ok(await manager.getSchema());
      host.vscode.workspace.isTrusted = false;
      assert.strictEqual(manager.getSchemaSync(), undefined);
      assert.strictEqual(await manager.getSchema(), undefined);
      await manager.refreshSchema();
      assert.strictEqual(fetch.calls, 1);
    });

    it('reports a generic error when the driver is not installed in the workspace', async () => {
      configure();
      host.vscode.workspace.workspaceFolders = [];
      assert.strictEqual(await manager.getSchema(), undefined);
      assert.strictEqual(host.messages.error.length, 1);
      assert.match(host.messages.error[0], /Failed to fetch schema/);
    });

    it('only resolves drivers from local file workspace folders', async () => {
      configure();
      host.vscode.workspace.workspaceFolders = [{ uri: { scheme: 'vscode-vfs', fsPath: workspace } }];
      assert.strictEqual(await manager.getSchema(), undefined);
      assert.deepStrictEqual(driverLog().configs, []);
    });

    it('postgres: connects with timeouts, reads the schema and closes the client', async () => {
      configure({ user: 'app', password: 'pw' });
      host.vscode.workspace.workspaceFolders = [{ uri: { scheme: 'file', fsPath: workspace } }];
      const schema = await manager.getSchema();
      assert.deepStrictEqual(schema?.tables, [{ name: 'users', schema: 'public', columns: [{ name: 'id', dataType: 'integer', nullable: false }] }]);
      const [config] = driverLog().configs;
      assert.deepStrictEqual([config.host, config.port, config.database, config.user, config.password], ['db.internal', 5432, 'app', 'app', 'pw']);
      assert.ok(Number(config.connectionTimeoutMillis) > 0 && Number(config.query_timeout) > 0);
      assert.strictEqual(driverLog().closed, 1);
    });

    it('mysql: passes the database name as a bound parameter, never in the SQL text', async () => {
      configure({ driver: 'mysql', database: "app'; DROP TABLE users; --", port: 3307 });
      host.vscode.workspace.workspaceFolders = [{ uri: { scheme: 'file', fsPath: workspace } }];
      const schema = await manager.getSchema();
      assert.deepStrictEqual(schema?.tables, [{ name: 'orders', schema: 'shop', columns: [{ name: 'total', dataType: 'decimal', nullable: true }] }]);
      const [query] = driverLog().queries;
      assert.deepStrictEqual(query.params, ["app'; DROP TABLE users; --"]);
      assert.ok(!query.sql.includes('DROP TABLE'));
      assert.strictEqual(driverLog().configs[0].port, 3307);
      assert.ok(Number(driverLog().configs[0].connectTimeout) > 0);
      assert.strictEqual(driverLog().closed, 1);
    });

    it('mssql: requires encryption with certificate validation and closes the pool', async () => {
      configure({ driver: 'mssql' });
      host.vscode.workspace.workspaceFolders = [{ uri: { scheme: 'file', fsPath: workspace } }];
      const schema = await manager.getSchema();
      assert.deepStrictEqual(schema?.tables, [{ name: 'Accounts', schema: 'dbo', columns: [{ name: 'Id', dataType: 'int', nullable: false }] }]);
      const [config] = driverLog().configs;
      assert.deepStrictEqual(config.options, { encrypt: true, trustServerCertificate: false });
      assert.deepStrictEqual([config.server, config.port], ['db.internal', 1433]);
      assert.strictEqual(driverLog().closed, 1);
    });

    it('introspection queries contain no configuration values', async () => {
      host.vscode.workspace.workspaceFolders = [{ uri: { scheme: 'file', fsPath: workspace } }];
      for (const driver of ['postgres', 'mysql', 'mssql'] as const) {
        configure({ driver, database: 'tenant_db_marker', user: 'user_marker' });
        await manager.getSchema();
        manager.dispose();
      }
      assert.strictEqual(driverLog().queries.length, 3);
      for (const { sql } of driverLog().queries) { assert.ok(!/tenant_db_marker|user_marker|db\.internal/.test(sql)); }
    });
  });

  describe('schema cache behaviour', () => {
    it('serves cached schemas without refetching until the TTL expires', async () => {
      let now = 1_000_000;
      Date.now = () => now;
      host.settings.schemaCacheTTL = 60;
      configure();
      const fetch = stubFetch(manager, async () => schemaOf('users'));
      const first = await manager.getSchema();
      assert.strictEqual(await manager.getSchema(), first);
      assert.strictEqual(manager.getSchemaSync(), first);
      now += 60_000;
      assert.strictEqual(await manager.getSchema(), first);
      assert.strictEqual(fetch.calls, 1);
      now += 1;
      assert.strictEqual(manager.getSchemaSync(), undefined);
      assert.notStrictEqual(await manager.getSchema(), first);
      assert.strictEqual(fetch.calls, 2);
    });

    it('applies schemaCacheTTL changes without dropping the cache', async () => {
      let now = 1_000_000;
      Date.now = () => now;
      configure();
      const fetch = stubFetch(manager, async () => schemaOf('users'));
      await manager.getSchema();
      now += 10_000;
      host.settings.schemaCacheTTL = 5;
      host.changeConfiguration('inlineSql.schemaCacheTTL');
      await manager.getSchema();
      assert.strictEqual(fetch.calls, 2);
      now += 4_000;
      await manager.getSchema();
      assert.strictEqual(fetch.calls, 2);
    });

    it('clamps invalid TTL settings', async () => {
      let now = 1_000_000;
      Date.now = () => now;
      for (const [ttl, lifetimeMs] of [[0, 1_000], [-5, 1_000], [1e9, 86_400_000], ['abc', 300_000], [Number.NaN, 300_000]] as Array<[unknown, number]>) {
        host.settings.schemaCacheTTL = ttl;
        configure();
        const fetch = stubFetch(manager, async () => schemaOf('users'));
        await manager.getSchema();
        now += lifetimeMs;
        await manager.getSchema();
        assert.strictEqual(fetch.calls, 1, `ttl ${String(ttl)} should live ${lifetimeMs} ms`);
        now += 1;
        await manager.getSchema();
        assert.strictEqual(fetch.calls, 2, `ttl ${String(ttl)} should expire after ${lifetimeMs} ms`);
        manager.dispose();
      }
    });

    it('invalidates the cache when the active connection changes', async () => {
      configure();
      const fetch = stubFetch(manager, async () => schemaOf('users'));
      await manager.getSchema();
      host.changeConfiguration('inlineSql.activeConnection');
      assert.strictEqual(manager.getSchemaSync(), undefined);
      await manager.getSchema();
      assert.strictEqual(fetch.calls, 2);
      host.changeConfiguration('inlineSql.formatting.indent');
      await manager.getSchema();
      assert.strictEqual(fetch.calls, 2);
    });

    it('backs off for 30 seconds after a failed fetch, then retries', async () => {
      let now = 1_000_000;
      Date.now = () => now;
      configure();
      let fail = true;
      const fetch = stubFetch(manager, async () => { if (fail) { throw new Error('down'); } return schemaOf('users'); });
      assert.strictEqual(await manager.getSchema(), undefined);
      assert.strictEqual(await manager.getSchema(), undefined);
      assert.strictEqual(fetch.calls, 1);
      assert.strictEqual(host.messages.error.length, 1);
      fail = false;
      now += 30_000;
      assert.ok(await manager.getSchema());
      assert.strictEqual(fetch.calls, 2);
    });

    it('postgres and mysql: use TLS with certificate validation only when ssl is enabled', async () => {
      for (const driver of ['postgres', 'mysql']) {
        for (const [settings, expected] of [
          [{}, undefined],
          [{ ssl: false }, undefined],
          [{ ssl: true }, { rejectUnauthorized: true }],
          [{ ssl: true, sslRejectUnauthorized: false }, { rejectUnauthorized: false }],
        ] as const) {
          manager?.dispose();
          driverLog().configs.length = 0;
          configure({ driver, ...settings });
          host.vscode.workspace.workspaceFolders = [{ uri: { scheme: 'file', fsPath: workspace } }];
          await manager.getSchema();
          assert.deepStrictEqual(driverLog().configs[0].ssl, expected, `${driver} ${JSON.stringify(settings)}`);
        }
      }
    });

    it('mssql: ssl false disables encryption and sslRejectUnauthorized false trusts the certificate', async () => {
      for (const [settings, expected] of [
        [{ ssl: false }, { encrypt: false, trustServerCertificate: false }],
        [{ sslRejectUnauthorized: false }, { encrypt: true, trustServerCertificate: true }],
      ] as const) {
        manager?.dispose();
        driverLog().configs.length = 0;
        configure({ driver: 'mssql', ...settings });
        host.vscode.workspace.workspaceFolders = [{ uri: { scheme: 'file', fsPath: workspace } }];
        await manager.getSchema();
        assert.deepStrictEqual(driverLog().configs[0].options, expected);
      }
    });

    it('rejects non-boolean TLS settings', () => {
      assert.strictEqual(configure({ ssl: 'yes' }).getActiveConnectionConfig(), undefined);
      manager.dispose();
      assert.strictEqual(configure({ sslRejectUnauthorized: 0 }).getActiveConnectionConfig(), undefined);
    });

    it('refreshSchema bypasses the cache and the retry back-off and reports the table count', async () => {
      configure();
      let fail = true;
      const fetch = stubFetch(manager, async () => { if (fail) { throw new Error('down'); } return schemaOf('users', 'orders'); });
      await manager.getSchema();
      fail = false;
      await manager.refreshSchema();
      assert.strictEqual(fetch.calls, 2);
      assert.deepStrictEqual(host.messages.info, ['Inline SQL: Schema refreshed — 2 tables loaded.']);
      await manager.refreshSchema();
      assert.strictEqual(fetch.calls, 3);
    });

    it('refreshSchema explains why it cannot run', async () => {
      host.vscode.workspace.isTrusted = false;
      configure();
      await manager.refreshSchema();
      host.vscode.workspace.isTrusted = true;
      host.settings.activeConnection = '';
      await manager.refreshSchema();
      host.settings.activeConnection = 'missing';
      await manager.refreshSchema();
      host.settings.activeConnection = 'main';
      host.settings.connections = [{ name: 'main', driver: 'postgres', host: 'db.internal', database: 'app', passwordEnv: ENV }];
      await manager.refreshSchema();
      host.settings.connections = [{ name: 'main', driver: 'oracle', host: 'db.internal', database: 'app' }];
      await manager.refreshSchema();
      assert.deepStrictEqual(host.messages.warning, [
        'Inline SQL: Cannot refresh schema — database connections require a trusted workspace.',
        'Inline SQL: Cannot refresh schema — no active connection. Set inlineSql.activeConnection.',
        'Inline SQL: Cannot refresh schema — no connection named "missing" in inlineSql.connections.',
        `Inline SQL: Cannot refresh schema — environment variable ${ENV} (passwordEnv) is not set.`,
        'Inline SQL: Cannot refresh schema — connection "main" has invalid settings.',
      ]);
    });

    it('completion gets the cached schema at once and never waits long for a slow database', async () => {
      configure();
      let resolve!: (schema: SchemaInfo) => void;
      const fetch = stubFetch(manager, () => new Promise(r => { resolve = r; }));
      const started = realNow();
      assert.strictEqual(await manager.getSchemaForCompletion(20), undefined);
      assert.ok(realNow() - started < 1000);
      assert.strictEqual(await manager.getSchemaForCompletion(20), undefined);
      assert.strictEqual(fetch.calls, 1, 'the background fetch is shared');
      resolve(schemaOf('users'));
      await new Promise(r => setImmediate(r));
      assert.deepStrictEqual((await manager.getSchemaForCompletion(20))?.tables.map(t => t.name), ['users']);
      assert.strictEqual(fetch.calls, 1);
    });

    it('completion uses a fast first fetch without waiting for the next request', async () => {
      configure();
      stubFetch(manager, async () => schemaOf('orders'));
      assert.deepStrictEqual((await manager.getSchemaForCompletion())?.tables.map(t => t.name), ['orders']);
    });

    it('stops serving schemas, discards in-flight results and removes listeners after dispose', async () => {
      configure();
      let resolve!: (schema: SchemaInfo) => void;
      stubFetch(manager, () => new Promise<SchemaInfo>(done => { resolve = done; }));
      const pending = manager.getSchema();
      manager.dispose();
      resolve(schemaOf('users'));
      assert.strictEqual(await pending, undefined);
      assert.strictEqual(manager.getSchemaSync(), undefined);
      assert.strictEqual(await manager.getSchema(), undefined);
      assert.strictEqual(host.listenerCount(), 0);
    });
  });
});

describe('Schema cache', () => {
  const realNow = Date.now;
  let now: number;
  beforeEach(() => { now = 5_000_000; Date.now = () => now; });
  afterEach(() => { Date.now = realNow; });
  const entry = (): SchemaInfo => ({ tables: [], lastUpdated: Date.now() });

  it('returns entries until the TTL has elapsed and then evicts them', () => {
    const cache = new SchemaCache(10);
    const schema = entry();
    cache.set('a', schema);
    now += 10_000;
    assert.strictEqual(cache.get('a'), schema);
    now += 1;
    assert.strictEqual(cache.get('a'), undefined);
    now -= 1;
    assert.strictEqual(cache.get('a'), undefined, 'expired entries are evicted');
  });

  it('defaults to five minutes and applies TTL changes to existing entries', () => {
    const cache = new SchemaCache();
    cache.set('a', entry());
    now += 300_000;
    assert.ok(cache.get('a'));
    cache.setTTL(1);
    assert.strictEqual(cache.get('a'), undefined);
  });

  it('keeps connections separate and invalidates one or all', () => {
    const cache = new SchemaCache(10);
    const [a, b, c] = [entry(), entry(), entry()];
    cache.set('a', a); cache.set('b', b); cache.set('c', c);
    assert.strictEqual(cache.get('b'), b);
    cache.invalidate('a');
    assert.deepStrictEqual([cache.get('a'), cache.get('b'), cache.get('c')], [undefined, b, c]);
    cache.invalidate();
    assert.deepStrictEqual([cache.get('b'), cache.get('c')], [undefined, undefined]);
    assert.strictEqual(cache.get('missing'), undefined);
  });
});

describe('buildSchemaFromRows', () => {
  let db: Module;
  before(() => { db = loadWithVscode<Module>(createVscodeStub().vscode, 'db/connectionManager'); });
  const build = (rows: Record<string, unknown>[]) => db.buildSchemaFromRows(rows, 's', 't', 'c', 'd', 'n');

  it('groups columns by table in row order', () => {
    const { tables } = build([
      { s: 'public', t: 'users', c: 'id', d: 'int', n: 'NO' },
      { s: 'public', t: 'orders', c: 'id', d: 'int', n: 'NO' },
      { s: 'public', t: 'users', c: 'email', d: 'text', n: 'YES' },
    ]);
    assert.deepStrictEqual(tables.map(t => [t.name, t.columns.map(c => c.name)]), [['users', ['id', 'email']], ['orders', ['id']]]);
  });

  it('understands the nullable encodings of all drivers', () => {
    const nullable = (value: unknown) => build([{ s: 'x', t: 't', c: 'c', d: 'int', n: value }]).tables[0].columns[0].nullable;
    assert.deepStrictEqual(['YES', 'yes', true, 1].map(nullable), [true, true, true, true]);
    assert.deepStrictEqual(['NO', false, 0, null, undefined].map(nullable), [false, false, false, false, false]);
  });

  it('skips incomplete rows and tolerates a missing schema column', () => {
    const { tables } = build([
      { s: 'x', t: null, c: 'c', d: 'int', n: 'NO' },
      { s: 'x', t: 't', c: undefined, d: 'int', n: 'NO' },
      { s: 'x', t: 't', c: 'c', n: 'NO' },
      { t: 't', c: 'c', d: 'int', n: 'NO' },
    ]);
    assert.deepStrictEqual(tables, [{ name: 't', schema: undefined, columns: [{ name: 'c', dataType: 'int', nullable: false }] }]);
  });

  it('does not confuse schema and table names that contain separators', () => {
    const { tables } = build([
      { s: 'a.b', t: 'c', c: 'x', d: 'int', n: 'NO' },
      { s: 'a', t: 'b.c', c: 'y', d: 'int', n: 'NO' },
    ]);
    assert.strictEqual(tables.length, 2);
  });
});
