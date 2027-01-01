const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { randomBytes } = require('node:crypto');
const atlas = require('./atlas-backup.cjs');
const { isPilot, configure, runDaily, schedule, prefix } = require('./cloud-backup.cjs');
const { isolated, verify } = require('./atlas-restore.cjs');
const { sync } = require('./windows-mirror.cjs');

test('backup runs only on the intended Render hostname and main branch', () => {
  const env = {
    RENDER_EXTERNAL_HOSTNAME: 'civicconnect-demo-b5yh.onrender.com',
    RENDER_GIT_BRANCH: 'main',
    RENDER_SERVICE_NAME: 'civicconnect-demo-b5yh',
  };
  assert.equal(isPilot(env), true);
  assert.equal(isPilot({ ...env, IS_PULL_REQUEST: 'true' }), false);
  assert.equal(isPilot({ ...env, RENDER_GIT_BRANCH: 'staging' }), false);
  assert.equal(isPilot({ ...env, RENDER_EXTERNAL_HOSTNAME: 'other.onrender.com' }), false);
  assert.equal(isPilot({ RENDER_SERVICE_NAME: 'civicconnect-demo' }), false);
});

test('opt-in configuration rejects non-R2 storage and invalid keys', (t) => {
  assert.throws(() => configure({}));
  const env = {
    S3_BUCKET: 'civicconnect-media',
    S3_ENDPOINT: 'https://' + 'a'.repeat(32) + '.r2.cloudflarestorage.com',
    S3_ACCESS_KEY_ID: 'fake',
    S3_SECRET_ACCESS_KEY: 'fake',
    MONGO_URI: 'mongodb://127.0.0.1/fixture',
    CLOUD_BACKUP_KEY: randomBytes(32).toString('base64'),
  };
  // The real Atlas parser must reject the loopback fixture. Stub only the
  // database parser so storage validation cannot pass for the wrong reason.
  assert.throws(() => configure(env), /check failed/);
  const fixture = { uri: env.MONGO_URI };
  const parser = t.mock.method(atlas, 'source', () => fixture);
  assert.throws(() => configure({ ...env, CLOUD_BACKUP_KEY: 'short' }));
  assert.throws(() => configure({ ...env, S3_PUBLIC_BASE_URL: 'https://example.invalid' }));
  assert.throws(() => configure({ ...env, S3_ENDPOINT: 'https://example.invalid' }));
  assert.equal(parser.mock.callCount(), 0);
  const config = configure(env);
  try {
    assert.deepEqual(parser.mock.calls[0].arguments, [env.MONGO_URI]);
    assert.equal(config.db, fixture);
  } finally {
    config.client.destroy();
  }
});
test('scheduler retries failures, avoids overlap and repeats next UTC day', async () => {
  let count = 0;
  const logs = [];
  let now = new Date('2026-12-24T23:59Z');
  const task = schedule(
    async (date) => {
      count++;
      if (count === 1) throw new Error('test');
      const day = date.toISOString().slice(0, 10);
      return { date: day, inventory: { [day]: 500 } };
    },
    (...args) => logs.push(args),
    () => now,
  );
  try {
    await task.tick();
    assert.equal(count, 1);
    await Promise.all([task.tick(), task.tick()]);
    await task.tick();
    assert.equal(count, 2);
    now = new Date('2026-12-25T00:01Z');
    await task.tick();
    assert.equal(count, 3);
    assert.deepEqual(logs.slice(-2), [
      ['Cloud backup verified', { date: '2026-12-25' }],
      ['Cloud backup inventory bytes', '{"2026-12-25":500}'],
    ]);
  } finally {
    task.stop();
  }
});

test('offline R2 stand-in verifies encrypted readback, retention and isolated recovery', async () => {
  const key = randomBytes(32);
  const day = new Date('2026-12-25T04:00Z');
  const name = prefix + 'atlas-2026-12-25.ccbak';
  const stale = prefix + 'atlas-2026-12-18.ccbak';
  const keep = [
    prefix + 'atlas-2026-12-19.ccbak',
    prefix + 'atlas-2026-12-17.ccbak',
    prefix + 'atlas-2026-02-31.ccbak',
    prefix + 'readme',
    'issues/photo.webp',
    'backups/other/atlas-2026-12-18.ccbak',
  ];
  const files = new Map([stale, ...keep].map((k) => [k, Buffer.alloc(1)]));
  const metadata = new Map([[stale, { job: 'civicconnect-mongo-v1', day: '2026-12-18' }]]);
  let writes = 0,
    corrupt = true;
  const permittedDeletes = new Set([stale]);
  const client = {
    async send(command) {
      const { Bucket, Key, Body, IfNoneMatch, Prefix, ContinuationToken } = command.input;
      assert.equal(Bucket, 'civicconnect-media');
      switch (command.constructor.name) {
        case 'GetObjectCommand': {
          if (!files.has(Key)) throw Object.assign(new Error(), { name: 'NoSuchKey' });
          const data = Buffer.from(files.get(Key));
          if (corrupt) data[21] ^= 1;
          return {
            Metadata: metadata.get(Key),
            ContentLength: data.length,
            Body: { transformToByteArray: async () => data },
          };
        }
        case 'HeadObjectCommand':
          return { Metadata: metadata.get(Key) };
        case 'PutObjectCommand':
          assert.equal(IfNoneMatch, '*');
          assert(!files.has(Key));
          writes++;
          files.set(Key, Body);
          metadata.set(Key, command.input.Metadata);
          return {};
        case 'ListObjectsV2Command': {
          assert.equal(Prefix, prefix);
          const keys = [...files.keys()].sort();
          const start = Number(ContinuationToken ?? 0);
          const end = start + 3;
          return {
            Contents: keys.slice(start, end).map((Key) => ({ Key, Size: files.get(Key).length })),
            NextContinuationToken: end < keys.length ? String(end) : undefined,
          };
        }
        case 'DeleteObjectCommand':
          assert(permittedDeletes.delete(Key));
          files.delete(Key);
          metadata.delete(Key);
          return {};
        default:
          throw new Error('unexpected storage call');
      }
    },
  };
  await isolated(async (db, uri, password) => {
    await db.collection('users').insertOne({ name: 'synthetic' });
    await db.collection('issues').insertMany([{ n: 1 }, { n: 2 }]);
    await db.collection('issues').createIndex({ n: 1 }, { unique: true });
    const config = { db: { uri, password }, client, key };
    await assert.rejects(runDaily(config, day), { code: 'ERR_ASSERTION' });
    assert(files.has(stale));
    corrupt = false;
    await assert.rejects(runDaily({ ...config, key: randomBytes(32) }, day));
    assert(files.has(stale));
    assert.equal((await runDaily(config, day)).expired, 1);
    assert(!files.has(stale));
    for (const k of keep) assert(files.has(k));
    assert.equal(writes, 1);
    const next = await runDaily(config, new Date('2026-12-25T23:00Z'));
    assert.equal(next.created, false);
    assert.equal(next.inventory['2026-12-19'], 'invalid');
    assert.equal(next.inventory['2026-12-20'], 'missing');
    assert.equal(next.inventory['2026-12-25'], files.get(name).length);
    assert.equal(Object.keys(next.inventory).length, 7);
    files.delete(name);
    assert.equal((await runDaily(config, day)).created, true);
    assert.equal(writes, 2);
    // Cross a year boundary with a full week of real encrypted fixture dumps.
    const week = [name];
    for (let offset = 1; offset <= 7; offset++) {
      const now = new Date(day.getTime() + offset * 86400000);
      const date = now.toISOString().slice(0, 10);
      if (offset === 7) permittedDeletes.add(name);
      const result = await runDaily(config, now);
      const { inventory, ...summary } = result;
      assert.deepEqual(summary, { date, created: true, expired: offset === 7 ? 1 : 0 });
      week.push(prefix + 'atlas-' + date + '.ccbak');
      if (week.length > 7) week.shift();
      if (week.length === 7) {
        assert.deepEqual(
          inventory,
          Object.fromEntries(
            week.map((key) => [
              key.slice(prefix.length + 6, prefix.length + 16),
              files.get(key).length,
            ]),
          ),
        );
      }
      assert.deepEqual([...files.keys()].sort(), [...keep, ...week].sort());
    }
    assert.equal(permittedDeletes.size, 0);
    assert.equal(writes, 9);
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cc-test-'));
    try {
      const now = new Date('2027-01-01T10:00Z');
      const reader = {
        send(cmd) {
          assert.equal(cmd.constructor.name, 'GetObjectCommand');
          assert(week.includes(cmd.input.Key));
          return client.send(cmd);
        },
      };
      corrupt = true;
      await assert.rejects(sync(reader, key, dir, now));
      corrupt = false;
      await assert.rejects(sync(reader, randomBytes(32), dir, now));
      assert.deepEqual(await fs.readdir(dir), []);
      const old = path.join(dir, 'atlas-2026-12-25.ccbak');
      await fs.writeFile(old, files.get(week[0]));
      const latest = week.at(-1);
      const bytes = files.get(latest);
      files.delete(latest);
      assert.deepEqual((await sync(reader, key, dir, now)).gaps, ['2027-01-01']);
      await fs.access(old);
      files.set(latest, bytes);
      const result = await sync(reader, key, dir, now);
      assert.deepEqual(result.gaps, []);
      assert.equal(result.files.length, 7);
      await assert.rejects(fs.access(old), { code: 'ENOENT' });
      assert.deepEqual(await sync({}, key, dir, now), result);
      const denied = {
        send: async () => {
          throw new Error('AccessDenied');
        },
      };
      await assert.rejects(sync(denied, key, dir, now, true), /AccessDenied/);
      corrupt = true;
      await assert.rejects(sync(reader, key, dir, now, true));
      corrupt = false;
      files.set(latest, files.get(week[0]));
      await assert.rejects(sync(reader, key, dir, now, true), /copies differ/);
      files.set(latest, bytes);
      assert.deepEqual(await sync(reader, key, dir, now, true), result);
      assert.deepEqual(await fs.readFile(path.join(dir, result.files[0])), bytes);
      await verify(path.join(dir, result.files[0]), key, true);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
