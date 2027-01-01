const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { S3Client, GetObjectCommand } = require('@aws-sdk/client-s3');
const { decrypt, expired, root } = require('./atlas-backup.cjs');

const prefix = 'backups/civicconnect/mongo-v1/';
const max = 32 * 1024 * 1024;

async function sync(client, key, dir, now = new Date(), probeReader = false) {
  assert.equal(key.length, 32);
  await fs.mkdir(dir, { recursive: true });
  const files = [];
  const gaps = [];
  for (let i = 0; i < 7; i++) {
    const day = new Date(now.getTime() - i * 86400000).toISOString().slice(0, 10);
    const name = 'atlas-' + day + '.ccbak';
    const file = path.join(dir, name);
    let cached = false;
    try {
      const stat = await fs.lstat(file);
      assert(stat.isFile() && stat.size > 36 && stat.size <= max);
      await decrypt(file, key);
      cached = true;
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    // Setup must prove the proposed reader works even with a full local cache.
    if (!cached || (probeReader && i === 0)) {
      let response;
      try {
        response = await client.send(
          new GetObjectCommand({
            Bucket: 'civicconnect-media',
            Key: prefix + name,
          }),
          { abortSignal: AbortSignal.timeout(90000) },
        );
      } catch (error) {
        if (error.name !== 'NoSuchKey') throw error;
        gaps.push(day);
        continue;
      }
      assert(response.Metadata?.job === 'civicconnect-mongo-v1' && response.Metadata.day === day);
      assert(response.ContentLength > 36 && response.ContentLength <= max);
      const bytes = await response.Body.transformToByteArray();
      assert.equal(bytes.length, response.ContentLength);
      const temp = file + '.' + randomUUID() + '.partial';
      await fs.writeFile(temp, bytes, { flag: 'wx', flush: true, mode: 0o600 });
      try {
        await decrypt(temp, key);
        // Publish without overwriting another run's verified archive.
        if (cached) {
          assert((await fs.readFile(file)).equals(bytes), 'Local and remote copies differ');
        } else {
          await fs.link(temp, file);
        }
      } finally {
        await fs.unlink(temp);
      }
    }
    files.push(name);
  }
  // Never prune on a missing day (including a sleeping Render service).
  if (!gaps.length) {
    const today = now.toISOString().slice(0, 10);
    for (const old of expired(await fs.readdir(dir), today)) {
      const target = path.join(dir, old);
      if (!(await fs.lstat(target)).isFile()) continue;
      await decrypt(target, key);
      await fs.unlink(target);
    }
  }
  return { files, gaps };
}

async function main() {
  assert(root);
  let data = '';
  for await (const chunk of process.stdin) data += chunk;
  const { endpoint, accessKeyId, secretAccessKey, secret, probeReader } = JSON.parse(data);
  assert(/^https:\/\/[a-f0-9]{32}\.r2\.cloudflarestorage\.com\/?$/.test(endpoint));
  assert(accessKeyId && secretAccessKey && secret);
  const client = new S3Client({
    region: 'auto',
    endpoint,
    forcePathStyle: true,
    credentials: { accessKeyId, secretAccessKey },
  });
  try {
    const result = await sync(
      client,
      Buffer.from(secret, 'base64'),
      path.join(root, 'r2'),
      new Date(),
      probeReader === true,
    );
    console.log(JSON.stringify(result));
    if (result.gaps.length) process.exitCode = 2;
  } finally {
    client.destroy();
  }
}
module.exports = { sync };
if (require.main === module)
  main().catch(() => {
    console.error('Mirror verification failed');
    process.exitCode = 1;
  });
