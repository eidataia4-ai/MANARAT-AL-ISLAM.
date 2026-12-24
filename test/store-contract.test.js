import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const read = path => readFile(new URL(path, import.meta.url), 'utf8');
const [server, home, client, product, admin, css, adminHtml] = await Promise.all([
  read('../server.js'), read('../public/index.html'), read('../public/script.js'),
  read('../public/product.js'), read('../public/admin.js'), read('../public/style.css'),
  read('../public/admin.html')
]);

test('numeric product URLs are accepted by the server route', () => {
  assert.match(server, /if \(!\/\^\\d\+\$\/\.test\(req\.params\.id\)\)/);
  const routePattern = /^\d+$/;
  assert.equal(routePattern.test('123'), true);
  assert.equal(routePattern.test('abc'), false);
});

test('customer product cards link to the dedicated product page', () => {
  assert.match(client, /href="\/product\/\$\{Number\(p\.id\)\}"/);
  assert.match(server, /app\.get\('\/product\/:id'/);
  assert.match(product, /productThumbs/);
  assert.match(server, /res\.set\('Cache-Control','no-store'\)/);
  assert.match(product, /slice\(0,5\)/);
});

test('product page and home page share the same cart storage contract', () => {
  assert.match(client, /localStorage\.getItem\("manaratCart"\)/);
  assert.match(product, /localStorage\.getItem\("manaratCart"\)/);
  assert.match(product, /cart\.push\(\{id:pid,qty:1\}\)/);
  assert.match(client, /function addToCart\(id\)/);
  assert.match(client, /renderProducts\(\);loadProducts\(\);loadStoreConfig\(\)/);
});

test('redundant inline product modal is removed', () => {
  assert.doesNotMatch(home, /id="productModal"/);
  assert.doesNotMatch(client, /productModal|showProduct\(/);
});

test('WhatsApp contact stays fixed at the side on mobile and desktop', () => {
  assert.match(css, /\.floating-whatsapp\{position:fixed/);
  assert.match(css, /@media\(max-width:720px\)\{\.floating-whatsapp\{right:10px;left:auto;top:50%;bottom:auto/);
  assert.match(home, /id="whatsappLink"/);
});

test('admin supports up to five product images and protected merchant operations', () => {
  assert.match(admin, /files\.length>5/);
  assert.match(admin, /images:draftImages/);
  assert.match(adminHtml, /id="imageFiles"/);
  assert.match(server, /const merchantOnly/);
  assert.match(server, /app\.post\('\/api\/products',auth,merchantOnly/);
});

test('order creation recalculates prices from the database inside a transaction', () => {
  assert.match(server, /await client\.query\('BEGIN'\)/);
  assert.match(server, /SELECT id,name,price::float AS price FROM products WHERE active=true/);
  assert.match(server, /await client\.query\('COMMIT'\)/);
});

test('server does not rerun schema DDL or overwrite merchant credentials at startup', () => {
  assert.doesNotMatch(server, /pool\.query\(schema\)/);
  assert.doesNotMatch(server, /ON CONFLICT\(email\) DO UPDATE SET name=EXCLUDED\.name, phone=EXCLUDED\.phone, password_hash=EXCLUDED\.password_hash/);
});

test('merchant can update the store WhatsApp number and change password securely', () => {
  assert.match(server, /app\.get\('\/api\/admin\/settings',auth,merchantOnly/);
  assert.match(server, /app\.put\('\/api\/admin\/settings',auth,merchantOnly/);
  assert.match(server, /app\.post\('\/api\/auth\/change-password',auth,merchantOnly/);
  assert.match(server, /bcrypt\.compare\(current,rows\[0\]\.password_hash\)/);
  assert.match(server, /bcrypt\.hash\(next,12\)/);
  assert.match(admin, /whatsappSettingsForm/);
  assert.match(admin, /changePasswordForm/);
  assert.match(adminHtml, /id="storeWhatsapp"/);
  assert.match(adminHtml, /id="currentPassword"/);
});

import { digitsOnly, extractBearerToken } from '../lib/phone.js';

test('phone normalization removes non-digits and supports Egyptian international formats', () => {
  assert.equal(digitsOnly('+20 11 53899605'), '201153899605');
  assert.equal(digitsOnly('011-5389-9605'), '01153899605');
  assert.equal(digitsOnly(null), '');
  const normalize = value => {
    const digits = digitsOnly(value);
    const local = digits.startsWith('20') ? digits.slice(2) : digits;
    return local.startsWith('0') ? local.slice(1) : local;
  };
  assert.equal(normalize('+20 11 53899605'), '1153899605');
  assert.equal(normalize('01153899605'), '1153899605');
});

test('bearer token extraction accepts case-insensitive schemes and whitespace', () => {
  assert.equal(extractBearerToken('Bearer abc.def.ghi'), 'abc.def.ghi');
  assert.equal(extractBearerToken('bearer   token-value'), 'token-value');
  assert.equal(extractBearerToken(''), '');
});

test('server uses shared phone normalization and secure order-code tracking', async () => {
  assert.match(server, /digitsOnly\(rows\[0\]\?\.whatsapp\|\|''\)/);
  assert.match(server, /app\.get\('\/api\/orders\/track'/);
  assert.match(server, /req\.query\.code/);
  assert.match(server, /crypto\.randomBytes\(16\)/);
  assert.match(server, /order_code=\$1/);
  assert.doesNotMatch(server, /digitsOnly\(req\.query\.phone\)/);
  assert.match(server, /extractBearerToken\(req\.headers\.authorization/);
});

test('product deletion is permanent while historical order item snapshots survive', async () => {
  assert.match(server, /app\.delete\('\/api\/products\/:id',auth,merchantOnly/);
  assert.match(server, /DELETE FROM products WHERE id=\$1/);
  assert.match(server, /app\.delete\('\/api\/orders\/:id',auth,merchantOnly/);
  assert.match((await read('../schema.sql')), /product_id BIGINT REFERENCES products\(id\) ON DELETE SET NULL/);
  assert.match((await read('../schema.sql')), /product_name VARCHAR\(120\) NOT NULL/);
  assert.match((await read('../schema.sql')), /unit_price NUMERIC\(12,2\) NOT NULL/);
});

test('delete endpoints reject malformed IDs before issuing SQL', () => {
  assert.match(server, /if\(!Number\.isSafeInteger\(id\)\|\|id<=0\)return res\.status\(400\)/);
});
