import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import pg from 'pg';
import webpush from 'web-push';
import { createStoreBackup, isAuthorizedCron } from './lib/backup.js';
import crypto from 'node:crypto';
import { digitsOnly, extractBearerToken } from './lib/phone.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const { Pool } = pg;
const VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY || '';
const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY || '';
if (VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) webpush.setVapidDetails('mailto:notifications@setelbeit-egypt.vercel.app', VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
const JWT_SECRET = process.env.JWT_SECRET || process.env.SESSION_SECRET;
if (!process.env.DATABASE_URL) { console.error('Missing environment variable: DATABASE_URL'); process.exit(1); }
if (!JWT_SECRET || JWT_SECRET.length < 32) { console.error('JWT_SECRET or SESSION_SECRET must be at least 32 characters.'); process.exit(1); }
const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : undefined, max: 5, idleTimeoutMillis: 30000, connectionTimeoutMillis: 10000 });
const app = express();
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(__dirname, 'public');
app.set('trust proxy', 1);
app.use(helmet({ contentSecurityPolicy: { directives: { defaultSrc: ["'self'"], imgSrc: ["'self'", 'data:', 'https:'], styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'], fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'], scriptSrc: ["'self'"], connectSrc: ["'self'"] } }, crossOriginResourcePolicy: { policy: 'cross-origin' } }));
const allowedOrigins = [...new Set(['https://minarat-al-islam.vercel.app','https://setelbeit-egypt.vercel.app','https://set-elbeit-syh84l0vi-tt0645359-6748s-projects.vercel.app', ...(process.env.CLIENT_ORIGIN || '').split(',').map(x=>x.trim()).filter(Boolean)])];
app.use(cors({ origin(origin, cb) { if (!origin || allowedOrigins.includes(origin)) return cb(null, true); return cb(new Error('Origin not allowed by CORS')); }, credentials: false }));
app.use(express.json({ limit: '12mb' }));
app.use(express.static(publicDir, { index: false, maxAge: process.env.NODE_ENV === 'production' ? '1h' : 0 }));
app.use('/api/auth', rateLimit({ windowMs: 15*60*1000, limit: 30, standardHeaders: 'draft-7', legacyHeaders: false }));
app.use('/api/orders', rateLimit({ windowMs: 15*60*1000, limit: 40, standardHeaders: 'draft-7', legacyHeaders: false }));

const asyncRoute = fn => (req,res,next)=>Promise.resolve(fn(req,res,next)).catch(next);
const clean = v => String(v ?? '').trim();
const sign = user => jwt.sign({ sub: String(user.id), role: user.role, name: user.name, ver: Number(user.token_version || 0) }, JWT_SECRET, { expiresIn: '7d', issuer: 'manarat-al-islam' });
const setMerchantCookie = (res, token) => res.cookie('manarat_admin_session', token, { httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'strict', path: '/api', maxAge: 7 * 24 * 60 * 60 * 1000 });
const clearMerchantCookie = res => res.clearCookie('manarat_admin_session', { httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'strict', path: '/api' });
const requestToken = req => { const match = String(req.headers.cookie || '').match(/(?:^|;\s*)manarat_admin_session=([^;]+)/); if (match) { try { return decodeURIComponent(match[1]); } catch {} } return extractBearerToken(req.headers.authorization || ''); };
async function auth(req,res,next) {
  const token = requestToken(req);
  if (!token) return res.status(401).json({ error:'سجل الدخول أولاً.' });
  try {
    const payload = jwt.verify(token, JWT_SECRET, { issuer:'manarat-al-islam' });
    const { rows } = await pool.query('SELECT id, role, token_version FROM users WHERE id=$1', [payload.sub]);
    const account = rows[0];
    if (!account || account.role !== payload.role || Number(account.token_version || 0) !== Number(payload.ver || 0)) return res.status(401).json({ error:'انتهت صلاحية الجلسة. سجل الدخول مرة أخرى.' });
    req.user = payload; next();
  } catch { return res.status(401).json({ error:'جلسة الدخول غير صالحة. سجل الدخول مرة أخرى.' }); }
}
const merchantOnly = (req,res,next) => req.user?.role === 'merchant' ? next() : res.status(403).json({ error:'هذه الصفحة مخصصة للتاجر.' });
const validEmail = s => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);
const validPhone = s => /^\+?[0-9 ()-]{8,20}$/.test(s);

const validImage = value => {
  if (!value) return true;
  if (typeof value !== 'string' || value.length > 2_100_000) return false;
  const match = /^data:image\/(png|jpeg|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$/i.exec(value);
  if (match) {
    const encoded = match[2];
    const bytes = Buffer.from(encoded, 'base64');
    if (!bytes.length || bytes.length > 1_500_000 || bytes.toString('base64').replace(/=+$/, '') !== encoded.replace(/=+$/, '')) return false;
    const isPng = bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    const isJpeg = bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    const isWebp = bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
    const isGif = bytes.length >= 6 && ['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6));
    const detected = isPng ? 'png' : isJpeg ? 'jpeg' : isWebp ? 'webp' : isGif ? 'gif' : null;
    return detected === match[1].toLowerCase();
  }
  try {
    const u = new URL(value);
    return u.protocol === 'https:' && !u.username && !u.password;
  } catch { return false; }
};


app.get('/', (_req,res)=>res.sendFile(path.join(publicDir,'index.html')));
app.get('/chat', (_req,res)=>{res.set('Cache-Control','no-store');res.sendFile(path.join(publicDir,'chat.html'));});
app.get('/admin/chat', (_req,res)=>{res.set('Cache-Control','no-store');res.sendFile(path.join(publicDir,'admin-chat.html'));});
app.get('/product/:id', (req,res)=>{ if (!/^\d+$/.test(req.params.id)) return res.status(404).send('المنتج غير موجود.'); res.set('Cache-Control','no-store'); res.sendFile(path.join(publicDir,'product.html')); });
app.get(['/admin','/merchant'], (_req,res)=>{res.set('Cache-Control','no-store');res.sendFile(path.join(publicDir,'admin.html'));});
app.get('/api/health', asyncRoute(async (_req,res)=>{ await pool.query('SELECT 1'); res.json({ ok:true, service:'منارة الإسلام - STORY API', database:'connected' }); }));

app.get('/api/store-config', asyncRoute(async (_req,res)=>{const {rows}=await pool.query('SELECT whatsapp FROM store_settings WHERE id=1');const phone=digitsOnly(rows[0]?.whatsapp||'');res.set('Cache-Control','no-store');res.json({name:'منارة الإسلام',whatsapp:phone});}));
app.get('/api/admin/settings',auth,merchantOnly,asyncRoute(async(_req,res)=>{const {rows}=await pool.query('SELECT whatsapp,updated_at FROM store_settings WHERE id=1');res.set('Cache-Control','no-store');res.json({settings:{whatsapp:rows[0]?.whatsapp||'',updated_at:rows[0]?.updated_at||null}});}));
app.put('/api/admin/settings',auth,merchantOnly,asyncRoute(async(req,res)=>{const raw=clean(req.body.whatsapp);const digits=digitsOnly(raw);const local=digits.startsWith('20')?digits.slice(2):digits;const normalized=local.startsWith('0')?local.slice(1):local;if(raw&&(!/^1[0125][0-9]{8}$/.test(normalized)||digits.length>15))return res.status(400).json({error:'اكتب رقم واتساب مصري صحيح، مثال 01123456789.'});const whatsapp=raw?digits:'';const {rows}=await pool.query('INSERT INTO store_settings(id,whatsapp,updated_at) VALUES(1,$1,NOW()) ON CONFLICT(id) DO UPDATE SET whatsapp=EXCLUDED.whatsapp,updated_at=NOW() RETURNING whatsapp,updated_at',[whatsapp]);res.set('Cache-Control','no-store');res.json({ok:true,settings:rows[0],message:'تم حفظ رقم واتساب المتجر.'});}));

app.post('/api/auth/register', asyncRoute(async (req,res)=>{
  const name=clean(req.body.name), email=clean(req.body.email).toLowerCase(), phone=clean(req.body.phone), password=String(req.body.password||'');
  if(name.length<2||name.length>100) return res.status(400).json({error:'اكتب الاسم بشكل صحيح.'});
  if(!validEmail(email)) return res.status(400).json({error:'البريد الإلكتروني غير صحيح.'});
  if(!validPhone(phone)) return res.status(400).json({error:'رقم الهاتف غير صحيح.'});
  if(password.length<10||password.length>72) return res.status(400).json({error:'كلمة المرور يجب أن تكون 10 أحرف على الأقل.'});
  const hash=await bcrypt.hash(password,12);
  try {
    const {rows}=await pool.query(`INSERT INTO users(name,email,phone,password_hash,role) VALUES($1,$2,$3,$4,'customer') RETURNING id,name,email,phone,role`,[name,email,phone,hash]);
    const user=rows[0]; res.status(201).json({token:sign(user),user});
  } catch(e) { if(e.code==='23505') return res.status(409).json({error:'البريد الإلكتروني مسجل بالفعل.'}); throw e; }
}));

app.post('/api/auth/login', asyncRoute(async (req,res)=>{
  const email=clean(req.body.email).toLowerCase(), password=String(req.body.password||''), expectedRole=req.body.role==='merchant'?'merchant':'customer';
  const {rows}=await pool.query('SELECT id,name,email,phone,password_hash,role,token_version FROM users WHERE email=$1 OR phone=$1 LIMIT 1',[email]);
  const user=rows[0];
  if(!user||user.role!==expectedRole||!(await bcrypt.compare(password,user.password_hash))) return res.status(401).json({error:'البريد الإلكتروني أو كلمة المرور غير صحيحة.'});
  delete user.password_hash; const token=sign(user); if(user.role==='merchant'){setMerchantCookie(res,token);res.set('Cache-Control','no-store');return res.json({user});} res.json({token,user});
}));
app.post('/api/auth/logout',(req,res)=>{clearMerchantCookie(res);res.set('Cache-Control','no-store');res.json({ok:true});});
app.get('/api/auth/me',auth,asyncRoute(async(req,res)=>{const {rows}=await pool.query('SELECT id,name,email,phone,role FROM users WHERE id=$1',[req.user.sub]);if(!rows[0])return res.status(401).json({error:'الحساب غير موجود.'});res.json({user:rows[0]});}));
app.post('/api/auth/change-password',auth,merchantOnly,asyncRoute(async(req,res)=>{const current=String(req.body.currentPassword||''),next=String(req.body.newPassword||'');if(next.length<10||next.length>72)return res.status(400).json({error:'كلمة المرور الجديدة لازم تكون من 10 إلى 72 حرفاً.'});const {rows}=await pool.query('SELECT id,password_hash FROM users WHERE id=$1 AND role=\'merchant\'',[req.user.sub]);if(!rows[0]||!(await bcrypt.compare(current,rows[0].password_hash)))return res.status(401).json({error:'كلمة المرور الحالية غير صحيحة.'});const hash=await bcrypt.hash(next,12);await pool.query('UPDATE users SET password_hash=$1,token_version=token_version+1 WHERE id=$2',[hash,req.user.sub]);clearMerchantCookie(res);res.set('Cache-Control','no-store');res.json({ok:true,message:'تم تغيير كلمة المرور. سجل الدخول مرة أخرى.'});}));

app.get('/api/products',asyncRoute(async(_req,res)=>{const {rows}=await pool.query('SELECT id,name,description AS desc,category,price::float AS price,image AS img,images FROM products WHERE active=true ORDER BY created_at DESC');res.set('Cache-Control','no-store');res.json({products:rows});}));
app.post('/api/products',auth,merchantOnly,asyncRoute(async(req,res)=>{const {name,description='',category,price,image='',images=[]}=req.body;const n=clean(name),c=clean(category),p=Number(price),img=String(image||''),gallery=Array.isArray(images)?images.slice(0,5):[];if(n.length<2||n.length>120||!c||c.length>50||!Number.isFinite(p)||p<0||!validImage(img)||gallery.some(x=>!validImage(x)))return res.status(400).json({error:'راجع بيانات المنتج والصور (حتى 5 صور).'});const mainImage=gallery[0]||img;const {rows}=await pool.query('INSERT INTO products(name,description,category,price,image,images) VALUES($1,$2,$3,$4,$5,$6::jsonb) RETURNING id,name,description AS desc,category,price::float AS price,image AS img,images',[n,clean(description).slice(0,500),c,p,mainImage,JSON.stringify(gallery)]);res.status(201).json({product:rows[0]});}));
app.put('/api/products/:id',auth,merchantOnly,asyncRoute(async(req,res)=>{const id=Number(req.params.id),{name,description='',category,price,image='',images=[]}=req.body,n=clean(name),c=clean(category),p=Number(price),img=String(image||''),gallery=Array.isArray(images)?images.slice(0,5):[];if(!Number.isSafeInteger(id)||n.length<2||n.length>120||!c||c.length>50||!Number.isFinite(p)||p<0||!validImage(img)||gallery.some(x=>!validImage(x)))return res.status(400).json({error:'راجع بيانات المنتج والصور.'});const mainImage=gallery[0]||img;const {rows}=await pool.query('UPDATE products SET name=$1,description=$2,category=$3,price=$4,image=$5,images=$6::jsonb,updated_at=NOW() WHERE id=$7 RETURNING id,name,description AS desc,category,price::float AS price,image AS img,images',[n,clean(description).slice(0,500),c,p,mainImage,JSON.stringify(gallery),id]);if(!rows[0])return res.status(404).json({error:'المنتج غير موجود.'});res.json({product:rows[0]});}));
app.delete('/api/products/:id',auth,merchantOnly,asyncRoute(async(req,res)=>{const id=Number(req.params.id);if(!Number.isSafeInteger(id)||id<=0)return res.status(400).json({error:'رقم المنتج غير صحيح.'});const result=await pool.query('DELETE FROM products WHERE id=$1',[id]);if(!result.rowCount)return res.status(404).json({error:'المنتج غير موجود.'});res.json({ok:true});}));

app.post('/api/orders',asyncRoute(async(req,res)=>{
  const {name,phone,address,notes='',items}=req.body||{};
  const customerName=clean(name),customerPhone=clean(phone),deliveryAddress=clean(address);
  const phoneDigits=customerPhone.replace(/[^0-9]/g,'');
  if(customerName.length<2||customerName.length>100)return res.status(400).json({error:'اكتب اسم العميل بشكل صحيح (من حرفين إلى 100 حرف).',field:'name'});
  const localPhone=phoneDigits.startsWith('20')?phoneDigits.slice(2):phoneDigits;
  const normalizedPhone=localPhone.startsWith('0')?localPhone.slice(1):localPhone;
  if(!/^[0-9 +()-]{10,20}$/.test(customerPhone)||!/^1[0125][0-9]{8}$/.test(normalizedPhone))return res.status(400).json({error:'رقم الهاتف غير صحيح. اكتب رقم موبايل مصري 11 رقم يبدأ بـ 010 أو 011 أو 012 أو 015، بدون كود الدولة.',field:'phone'});
  if(deliveryAddress.length<5||deliveryAddress.length>500)return res.status(400).json({error:'اكتب عنوان التوصيل بالتفصيل (5 أحرف على الأقل).',field:'address'});
  if(!Array.isArray(items)||!items.length||items.length>50)return res.status(400).json({error:'السلة فارغة أو عدد المنتجات غير صالح. ارجع للسلة وأضف المنتجات من جديد.',field:'items'});
  let customerId=null;const token=extractBearerToken(req.headers.authorization||'');if(token){try{const payload=jwt.verify(token,JWT_SECRET,{issuer:'manarat-al-islam'});if(payload.role==='customer')customerId=Number(payload.sub);}catch{}}
  const ids=[...new Set(items.map(x=>Number(x?.id)))];
  if(ids.some(x=>!Number.isSafeInteger(x)||x<=0))return res.status(400).json({error:'تعذر تحديد أحد المنتجات في السلة. احذف المنتجات من السلة وأضفها مرة أخرى.',field:'product_id'});
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    const {rows:products}=await client.query('SELECT id,name,price::float AS price FROM products WHERE active=true AND id=ANY($1::bigint[]) FOR SHARE',[ids]);
    if(products.length!==ids.length){await client.query('ROLLBACK');return res.status(400).json({error:'أحد المنتجات لم يعد متاحاً. حدّث المتجر ثم أضفه للسلة مرة أخرى.',field:'product_unavailable'});}
    const byId=new Map(products.map(p=>[Number(p.id),p]));let total=0;const normalized=[];
    for(const item of items){
      const product=byId.get(Number(item?.id)),qty=Number(item?.qty);
      if(!product||!Number.isInteger(qty)||qty<1||qty>99){await client.query('ROLLBACK');return res.status(400).json({error:'كمية أحد المنتجات غير صحيحة. عدّل الكمية في السلة وحاول مرة أخرى.',field:'quantity'});}
      const line=product.price*qty;total+=line;normalized.push({...product,qty,line});
    }
    const code='AT-'+crypto.randomBytes(16).toString('hex').slice(0,29).toUpperCase();
    const inserted=await client.query(`INSERT INTO orders(order_code,customer_id,customer_name,customer_phone,address,notes,total) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id,order_code,status,total::float AS total,created_at`,[code,customerId,customerName,customerPhone,deliveryAddress,clean(notes).slice(0,500),total]);
    const order=inserted.rows[0];
    for(const p of normalized)await client.query('INSERT INTO order_items(order_id,product_id,product_name,unit_price,quantity,line_total) VALUES($1,$2,$3,$4,$5,$6)',[order.id,p.id,p.name,p.price,p.qty,p.line]);
    await client.query('COMMIT');
    res.set('Cache-Control','no-store');
    res.status(201).json({ok:true,message:'تم تسجيل الطلب بنجاح.',order:{...order,code:order.order_code,items:normalized.map(p=>({id:p.id,name:p.name,price:p.price,qty:p.qty}))}});
  }catch(e){await client.query('ROLLBACK');console.error('ORDER_CREATE_FAILED',e?.code||'unknown',e?.message||'');throw e;}finally{client.release();}
}));
app.get('/api/orders/track',rateLimit({windowMs:15*60*1000,limit:8,standardHeaders:'draft-7',legacyHeaders:false}),asyncRoute(async(req,res)=>{const code=clean(req.query.code).toUpperCase();if(!/^AT-[A-F0-9]{10,32}$/.test(code))return res.status(400).json({error:'اكتب رقم طلب صحيح.'});const {rows}=await pool.query(`SELECT o.order_code AS code,o.status,o.total::float AS total,o.created_at AS "createdAt",COALESCE(json_agg(json_build_object('name',i.product_name,'quantity',i.quantity)) FILTER(WHERE i.id IS NOT NULL),'[]') AS items FROM orders o LEFT JOIN order_items i ON i.order_id=o.id WHERE o.order_code=$1 GROUP BY o.id LIMIT 1`,[code]);res.set('Cache-Control','no-store');if(!rows[0])return res.status(404).json({error:'رقم الطلب غير موجود. راجع الرقم وحاول مرة أخرى.'});res.json({order:rows[0]});}));
app.get('/api/orders/mine',auth,asyncRoute(async(req,res)=>{if(req.user.role!=='customer')return res.status(403).json({error:'حساب عميل فقط.'});const {rows}=await pool.query(`SELECT o.id,o.order_code AS code,o.customer_name AS name,o.customer_phone AS phone,o.address,o.notes,o.status,o.total::float AS total,o.created_at AS "createdAt",COALESCE(json_agg(json_build_object('name',i.product_name,'price',i.unit_price::float,'qty',i.quantity)) FILTER(WHERE i.id IS NOT NULL),'[]') AS items FROM orders o LEFT JOIN order_items i ON i.order_id=o.id WHERE o.customer_id=$1 GROUP BY o.id ORDER BY o.created_at DESC`,[req.user.sub]);res.json({orders:rows});}));
app.get('/api/orders',auth,merchantOnly,asyncRoute(async(_req,res)=>{const {rows}=await pool.query(`SELECT o.id,o.order_code AS code,o.customer_name AS name,o.customer_phone AS phone,o.address,o.notes,o.status,o.total::float AS total,o.created_at AS "createdAt",o.completed_at AS "completedAt",COALESCE(json_agg(json_build_object('id',i.product_id,'name',i.product_name,'price',i.unit_price::float,'qty',i.quantity)) FILTER(WHERE i.id IS NOT NULL),'[]') AS items FROM orders o LEFT JOIN order_items i ON i.order_id=o.id GROUP BY o.id ORDER BY o.created_at DESC`);res.json({orders:rows});}));
app.patch('/api/orders/:id/status',auth,merchantOnly,asyncRoute(async(req,res)=>{
  const id=Number(req.params.id),status=clean(req.body.status);
  if(!Number.isSafeInteger(id)||!['new','preparing','delivered','cancelled'].includes(status))return res.status(400).json({error:'حالة الطلب غير صحيحة.'});
  const {rows}=await pool.query(
    "UPDATE orders SET status=$1::varchar(20), completed_at=CASE WHEN $1::varchar(20)=$3::varchar(20) THEN NOW() ELSE NULL END WHERE id=$2 RETURNING id,order_code AS code,status,total::float AS total",
    [status,id,'delivered']
  );
  if(!rows[0])return res.status(404).json({error:'الطلب غير موجود.'});
  res.json({order:rows[0]});
}));
app.delete('/api/orders/:id',auth,merchantOnly,asyncRoute(async(req,res)=>{const id=Number(req.params.id);if(!Number.isSafeInteger(id)||id<=0)return res.status(400).json({error:'رقم الطلب غير صحيح.'});const result=await pool.query('DELETE FROM orders WHERE id=$1',[id]);if(!result.rowCount)return res.status(404).json({error:'الطلب غير موجود.'});res.json({ok:true});}));
app.get('/api/admin/stats',auth,merchantOnly,asyncRoute(async(_req,res)=>{const {rows}=await pool.query(`SELECT COUNT(*)::int AS all_orders,COUNT(*) FILTER(WHERE status='new')::int AS new_orders,COUNT(*) FILTER(WHERE status='preparing')::int AS preparing_orders,COUNT(*) FILTER(WHERE status='delivered')::int AS delivered_orders,COALESCE(SUM(total) FILTER(WHERE status='delivered'),0)::float AS delivered_sales,(SELECT COUNT(*)::int FROM products WHERE active=true) AS products_count,(SELECT COUNT(*)::int FROM users WHERE role='customer') AS customers_count FROM orders`);res.json({stats:rows[0]});}));


let chatSchemaPromise;
async function ensureChatSchema(){
  if(!chatSchemaPromise) chatSchemaPromise=(async()=>{
    await pool.query(`CREATE TABLE IF NOT EXISTS chat_threads (
      id BIGSERIAL PRIMARY KEY, customer_name VARCHAR(100) NOT NULL,
      customer_phone VARCHAR(24) NOT NULL, access_token_hash CHAR(64) NOT NULL UNIQUE,
      status VARCHAR(12) NOT NULL DEFAULT 'open' CHECK(status IN ('open','closed')),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
    await pool.query(`CREATE TABLE IF NOT EXISTS chat_messages (
      id BIGSERIAL PRIMARY KEY, thread_id BIGINT NOT NULL REFERENCES chat_threads(id) ON DELETE CASCADE,
      sender VARCHAR(10) NOT NULL CHECK(sender IN ('customer','merchant')),
      body VARCHAR(2000) NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), read_at TIMESTAMPTZ
    )`);
    await pool.query('CREATE INDEX IF NOT EXISTS idx_chat_messages_thread ON chat_messages(thread_id,id)');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_chat_threads_updated ON chat_threads(updated_at DESC)');
    await pool.query(`CREATE TABLE IF NOT EXISTS admin_push_subscriptions (endpoint TEXT PRIMARY KEY, subscription JSONB NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
  })();
  return chatSchemaPromise;
}
const chatLimiter=rateLimit({windowMs:60*1000,limit:20,standardHeaders:'draft-7',legacyHeaders:false});
const chatTokenHash=value=>crypto.createHash('sha256').update(String(value||'')).digest('hex');
async function notifyChatAdmins(threadId, customerName) {
  if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY) return;
  try {
    await ensureChatSchema();
    const { rows } = await pool.query('SELECT endpoint, subscription FROM admin_push_subscriptions');
    if (!rows.length) { console.warn('CHAT_PUSH_NO_SUBSCRIPTIONS'); return; }
    let sent = 0;
    const payload = JSON.stringify({ title: 'رسالة جديدة من ست البيت', body: `${String(customerName || 'عميل').slice(0,80)} أرسل رسالة جديدة`, url: `/admin/chat?thread=${encodeURIComponent(threadId)}` });
    await Promise.all(rows.map(async row => {
      try { await webpush.sendNotification(row.subscription, payload, { TTL: 60 * 60 }); sent++; }
      catch (error) { if (error.statusCode === 404 || error.statusCode === 410) await pool.query('DELETE FROM admin_push_subscriptions WHERE endpoint=$1', [row.endpoint]); else console.error('CHAT_PUSH_FAILED', error.statusCode || 'unknown'); }
    }));
    console.log('CHAT_PUSH_SENT', sent);
  } catch (error) { console.error('CHAT_PUSH_DISPATCH_FAILED', error?.message || 'unknown'); }
}
const customerChatThread=asyncRoute(async(req,res,next)=>{
  await ensureChatSchema();
  const token=clean(req.headers['x-chat-token']);
  if(!/^[a-f0-9]{64}$/i.test(token))return res.status(401).json({error:'افتح محادثتك من نفس الجهاز.'});
  const {rows}=await pool.query('SELECT id,customer_name,status FROM chat_threads WHERE access_token_hash=$1',[chatTokenHash(token)]);
  if(!rows[0])return res.status(401).json({error:'المحادثة غير موجودة. ابدأ محادثة جديدة.'});
  req.chatThread=rows[0];next();
});
app.get('/api/admin/push/public-key',(_req,res)=>{ if(!VAPID_PUBLIC_KEY||!VAPID_PRIVATE_KEY)return res.status(503).json({error:'الإشعارات غير مهيأة حالياً.'});res.set('Cache-Control','no-store');res.json({publicKey:VAPID_PUBLIC_KEY}); });
app.post('/api/admin/push/subscribe',auth,merchantOnly,asyncRoute(async(req,res)=>{ await ensureChatSchema(); const s=req.body?.subscription; if(!s||typeof s.endpoint!=='string'||!s.endpoint.startsWith('https://')||!s.keys?.p256dh||!s.keys?.auth)return res.status(400).json({error:'بيانات الإشعار غير صالحة.'}); await pool.query('INSERT INTO admin_push_subscriptions(endpoint,subscription,updated_at) VALUES($1,$2::jsonb,NOW()) ON CONFLICT(endpoint) DO UPDATE SET subscription=EXCLUDED.subscription,updated_at=NOW()',[s.endpoint,JSON.stringify(s)]);res.json({ok:true}); }));
app.delete('/api/admin/push/subscribe',auth,merchantOnly,asyncRoute(async(req,res)=>{ await ensureChatSchema(); const endpoint=clean(req.body?.endpoint); if(endpoint)await pool.query('DELETE FROM admin_push_subscriptions WHERE endpoint=$1',[endpoint]);res.json({ok:true}); }));
app.post('/api/chat/start',chatLimiter,asyncRoute(async(req,res)=>{
  await ensureChatSchema();
  const name=clean(req.body.name),phone=clean(req.body.phone),first=clean(req.body.message);
  const digits=phone.replace(/\D/g,'');
  if(name.length<2||name.length>100)return res.status(400).json({error:'اكتب اسمك بشكل صحيح.'});
  if(!/^01[0125]\d{8}$/.test(digits))return res.status(400).json({error:'اكتب رقم موبايل مصري صحيح.'});
  if(first.length<1||first.length>2000)return res.status(400).json({error:'اكتب رسالتك (حتى 2000 حرف).'});
  const token=crypto.randomBytes(32).toString('hex');
  const client=await pool.connect();
  try{await client.query('BEGIN');
    const t=await client.query('INSERT INTO chat_threads(customer_name,customer_phone,access_token_hash) VALUES($1,$2,$3) RETURNING id,status',[name,digits,chatTokenHash(token)]);
    const m=await client.query('INSERT INTO chat_messages(thread_id,sender,body) VALUES($1,\'customer\',$2) RETURNING id,sender,body,created_at AS "createdAt"',[t.rows[0].id,first]);
    await client.query('COMMIT');await notifyChatAdmins(t.rows[0].id,name);res.status(201).json({thread:t.rows[0],token,messages:m.rows});
  }catch(e){await client.query('ROLLBACK');throw e}finally{client.release()}
}));
app.get('/api/chat/messages',chatLimiter,customerChatThread,asyncRoute(async(req,res)=>{
  const {rows}=await pool.query('SELECT id,sender,body,created_at AS "createdAt" FROM chat_messages WHERE thread_id=$1 ORDER BY id',[req.chatThread.id]);
  await pool.query("UPDATE chat_messages SET read_at=NOW() WHERE thread_id=$1 AND sender='merchant' AND read_at IS NULL",[req.chatThread.id]);
  res.set('Cache-Control','no-store');res.json({thread:req.chatThread,messages:rows});
}));
app.post('/api/chat/messages',chatLimiter,customerChatThread,asyncRoute(async(req,res)=>{
  if(req.chatThread.status!=='open')return res.status(403).json({error:'المحادثة مغلقة حالياً.'});
  const body=clean(req.body.message);if(!body||body.length>2000)return res.status(400).json({error:'الرسالة مطلوبة وبحد أقصى 2000 حرف.'});
  const {rows}=await pool.query("INSERT INTO chat_messages(thread_id,sender,body) VALUES($1,'customer',$2) RETURNING id,sender,body,created_at AS \"createdAt\"",[req.chatThread.id,body]);
  await pool.query('UPDATE chat_threads SET updated_at=NOW() WHERE id=$1',[req.chatThread.id]);
  await notifyChatAdmins(req.chatThread.id,req.chatThread.customer_name);
  res.status(201).json({message:rows[0]});
}));
app.get('/api/admin/chats',auth,merchantOnly,asyncRoute(async(_req,res)=>{
  await ensureChatSchema();
  const {rows}=await pool.query(`SELECT t.id,t.customer_name AS name,t.customer_phone AS phone,t.status,t.updated_at AS "updatedAt",
    (SELECT body FROM chat_messages m WHERE m.thread_id=t.id ORDER BY m.id DESC LIMIT 1) AS "lastMessage",
    (SELECT COUNT(*)::int FROM chat_messages m WHERE m.thread_id=t.id AND m.sender='customer' AND m.read_at IS NULL) AS unread
    FROM chat_threads t ORDER BY t.updated_at DESC LIMIT 200`);
  res.set('Cache-Control','no-store');res.json({chats:rows});
}));
app.get('/api/admin/chats/:id/messages',auth,merchantOnly,asyncRoute(async(req,res)=>{
  await ensureChatSchema();const id=Number(req.params.id);if(!Number.isSafeInteger(id)||id<1)return res.status(400).json({error:'رقم المحادثة غير صحيح.'});
  const t=await pool.query('SELECT id,customer_name AS name,customer_phone AS phone,status FROM chat_threads WHERE id=$1',[id]);if(!t.rows[0])return res.status(404).json({error:'المحادثة غير موجودة.'});
  const {rows}=await pool.query('SELECT id,sender,body,created_at AS "createdAt" FROM chat_messages WHERE thread_id=$1 ORDER BY id',[id]);
  await pool.query("UPDATE chat_messages SET read_at=NOW() WHERE thread_id=$1 AND sender='customer' AND read_at IS NULL",[id]);
  res.set('Cache-Control','no-store');res.json({thread:t.rows[0],messages:rows});
}));
app.post('/api/admin/chats/:id/messages',auth,merchantOnly,asyncRoute(async(req,res)=>{
  await ensureChatSchema();const id=Number(req.params.id),body=clean(req.body.message);
  if(!Number.isSafeInteger(id)||id<1||!body||body.length>2000)return res.status(400).json({error:'راجع الرسالة.'});
  const t=await pool.query("SELECT status FROM chat_threads WHERE id=$1",[id]);if(!t.rows[0])return res.status(404).json({error:'المحادثة غير موجودة.'});
  if(t.rows[0].status!=='open')return res.status(403).json({error:'أعد فتح المحادثة قبل الرد.'});
  const {rows}=await pool.query("INSERT INTO chat_messages(thread_id,sender,body) VALUES($1,'merchant',$2) RETURNING id,sender,body,created_at AS \"createdAt\"",[id,body]);
  await pool.query('UPDATE chat_threads SET updated_at=NOW() WHERE id=$1',[id]);res.status(201).json({message:rows[0]});
}));
app.delete('/api/admin/chats/:id',auth,merchantOnly,asyncRoute(async(req,res)=>{
  await ensureChatSchema();
  const id=Number(req.params.id);
  if(!Number.isSafeInteger(id)||id<1)return res.status(400).json({error:'رقم المحادثة غير صحيح.'});
  const result=await pool.query('DELETE FROM chat_threads WHERE id=$1',[id]);
  if(!result.rowCount)return res.status(404).json({error:'المحادثة غير موجودة.'});
  res.json({ok:true,message:'تم حذف المحادثة ورسائلها.'});
}));
app.patch('/api/admin/chats/:id/status',auth,merchantOnly,asyncRoute(async(req,res)=>{
  await ensureChatSchema();const id=Number(req.params.id),status=clean(req.body.status);
  if(!Number.isSafeInteger(id)||id<1||!['open','closed'].includes(status))return res.status(400).json({error:'حالة المحادثة غير صحيحة.'});
  const {rows}=await pool.query('UPDATE chat_threads SET status=$1,updated_at=NOW() WHERE id=$2 RETURNING id,status',[status,id]);
  if(!rows[0])return res.status(404).json({error:'المحادثة غير موجودة.'});res.json({thread:rows[0]});
}));

app.get('/api/internal/backup', asyncRoute(async(req,res)=>{
  if(!isAuthorizedCron(req))return res.status(401).json({error:'غير مصرح.'});
  const result=await createStoreBackup(pool);
  res.set('Cache-Control','no-store');
  res.json({ok:true,backup:result});
}));

app.use((req,res)=>res.status(404).json({error:'المسار غير موجود.'}));
app.use((err,_req,res,_next)=>{console.error(err);if(err.message==='Origin not allowed by CORS')return res.status(403).json({error:'المصدر غير مسموح.'});res.status(500).json({error:'حدث خطأ في الخادم. حاول مرة أخرى.'});});
export default app;
