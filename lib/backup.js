import { put, list, del } from '@vercel/blob';
import { createCipheriv, randomBytes, timingSafeEqual } from 'node:crypto';
import { gzipSync } from 'node:zlib';

const TABLES = ['users', 'products', 'orders', 'order_items', 'store_settings', 'chat_threads', 'chat_messages'];
const RETENTION_DAYS = 30;
const MAX_ASSET_BYTES = 150 * 1024 * 1024;

export function isAuthorizedCron(req) {
  const secret = process.env.CRON_SECRET || '';
  const supplied = String(req.headers.authorization || '');
  if (!secret || !supplied.startsWith('Bearer ')) return false;
  const actual = Buffer.from(supplied.slice(7));
  const expected = Buffer.from(secret);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export async function createStoreBackup(pool) {
  const token = process.env.BLOB_READ_WRITE_TOKEN;
  const key = Buffer.from(process.env.BACKUP_ENCRYPTION_KEY || '', 'hex');
  if (!token) throw new Error('Backup storage token is not configured');
  if (key.length !== 32) throw new Error('Backup encryption key must be 32 bytes');

  const payload = {
    format: 'set-elbeit-backup-v1',
    createdAt: new Date().toISOString(),
    database: 'manarat_store',
    tables: {},
    tableCounts: {},
    schema: {},
    sequences: [],
    blobAssets: []
  };

  const client = await pool.connect();
  try {
    await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    for (const table of TABLES) {
      const result = await client.query('SELECT * FROM public."' + table + '"');
      payload.tables[table] = result.rows;
      payload.tableCounts[table] = result.rowCount;
    }
    const columns = await client.query(
      'SELECT table_name, column_name, ordinal_position, data_type, udt_name, is_nullable, column_default ' +
      'FROM information_schema.columns WHERE table_schema = $1 AND table_name = ANY($2::text[]) ' +
      'ORDER BY table_name, ordinal_position',
      ['public', TABLES]
    );
    const constraints = await client.query(
      'SELECT tc.table_name, tc.constraint_name, tc.constraint_type, pg_get_constraintdef(c.oid) AS definition ' +
      'FROM information_schema.table_constraints tc ' +
      'JOIN pg_constraint c ON c.conname = tc.constraint_name ' +
      'JOIN pg_class t ON t.oid = c.conrelid ' +
      'JOIN pg_namespace n ON n.oid = t.relnamespace ' +
      'WHERE n.nspname = $1 AND tc.table_name = ANY($2::text[]) ' +
      'ORDER BY tc.table_name, tc.constraint_name',
      ['public', TABLES]
    );
    const indexes = await client.query(
      'SELECT tablename, indexname, indexdef FROM pg_indexes ' +
      'WHERE schemaname = $1 AND tablename = ANY($2::text[]) ORDER BY tablename, indexname',
      ['public', TABLES]
    );
    const sequences = await client.query(
      'SELECT schemaname, sequencename, last_value FROM pg_sequences WHERE schemaname = $1 ORDER BY sequencename',
      ['public']
    );
    payload.schema = { columns: columns.rows, constraints: constraints.rows, indexes: indexes.rows };
    payload.sequences = sequences.rows;
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }

  let cursor;
  let blobs = [];
  do {
    const page = await list({ limit: 1000, ...(cursor ? { cursor } : {}), token });
    blobs = blobs.concat(page.blobs || []);
    cursor = page.hasMore ? page.cursor : undefined;
  } while (cursor);

  let assetBytes = 0;
  for (const blob of blobs) {
    if (!blob.pathname || blob.pathname.startsWith('backups/')) continue;
    const response = await fetch(blob.url);
    if (!response.ok) throw new Error('Could not read a stored product asset for backup');
    const bytes = Buffer.from(await response.arrayBuffer());
    assetBytes += bytes.length;
    if (assetBytes > MAX_ASSET_BYTES) throw new Error('Product assets exceed the safe backup size limit');
    payload.blobAssets.push({
      pathname: blob.pathname,
      contentType: blob.contentType || 'application/octet-stream',
      data: bytes.toString('base64')
    });
  }

  const compressed = gzipSync(Buffer.from(JSON.stringify(payload)), { level: 9 });
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(compressed), cipher.final()]);
  const encrypted = Buffer.concat([Buffer.from('SEB1'), iv, cipher.getAuthTag(), ciphertext]);
  const pathname = 'backups/set-elbeit-' + Date.now() + '.seb';

  await put(pathname, encrypted, {
    access: 'public',
    token,
    contentType: 'application/octet-stream',
    addRandomSuffix: false
  });

  let cleanup = 'ok';
  try {
    const oldBackups = await list({ prefix: 'backups/set-elbeit-', limit: 1000, token });
    const cutoff = Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000;
    const expired = (oldBackups.blobs || []).filter(item =>
      item.pathname !== pathname && new Date(item.uploadedAt).getTime() < cutoff
    );
    if (expired.length) await del(expired.map(item => item.pathname), { token });
  } catch {
    cleanup = 'deferred';
  }

  return {
    path: pathname,
    createdAt: payload.createdAt,
    tableCounts: payload.tableCounts,
    assetCount: payload.blobAssets.length,
    assetBytes,
    encryptedBytes: encrypted.length,
    retentionDays: RETENTION_DAYS,
    cleanup
  };
}
