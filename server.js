import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import pg from 'pg';
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { put } from '@vercel/blob';
const scrypt = promisify(crypto.scrypt);
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const { Pool } = pg;
const required = ['DATABASE_URL'];
for (const key of required) if (!process.env[key]) { console.error(`Missing environment variable: ${key}`); process.exit(1); }
const JWT_SECRET = process.env.JWT_SECRET || process.env.SESSION_SECRET;
if (!JWT_SECRET || JWT_SECRET.length < 32) { console.error('Set JWT_SECRET or SESSION_SECRET (32+ characters).'); process.exit(1); }
const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : undefined, max: 5, idleTimeoutMillis: 30000, connectionTimeoutMillis: 10000 });
const app = express();
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(__dirname, 'public');
app.set('trust proxy', 1);
app.use(helmet({ contentSecurityPolicy: { directives: { defaultSrc: ["'self'"], imgSrc: ["'self'", 'data:', 'https:'], styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'], fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'], scriptSrc: ["'self'"], connectSrc: ["'self'"] } }, crossOriginResourcePolicy: { policy: 'cross-origin' } }));
const allowedOrigins = (process.env.CLIENT_ORIGIN || '').split(',').map(x=>x.trim()).filter(Boolean);
app.use((req,res,next)=>{ const origin=req.get('origin'); const self=`${req.protocol}://${req.get('host')}`; if(!origin || origin===self) return next(); return cors({origin:allowedOrigins,credentials:false})(req,res,next); });
app.use(express.json({ limit: '12mb' }));
app.use(express.static(publicDir, { index: false, maxAge: process.env.NODE_ENV === 'production' ? '1h' : 0 }));
app.use('/api/auth', rateLimit({ windowMs: 15*60*1000, limit: 30, standardHeaders: 'draft-7', legacyHeaders: false }));
app.use('/api/orders', rateLimit({ windowMs: 15*60*1000, limit: 40, standardHeaders: 'draft-7', legacyHeaders: false }));

const asyncRoute = fn => (req,res,next)=>Promise.resolve(fn(req,res,next)).catch(next);
const clean = v => String(v ?? '').trim();
const sign = user => jwt.sign({ sub: String(user.id), role: user.role, name: user.name }, process.env.JWT_SECRET, { expiresIn: '7d', issuer: 'manarat-al-islam' });
function auth(req,res,next) {
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i,'');
  if (!token) return res.status(401).json({ error:'سجل الدخول أولاً.' });
  try { req.user = jwt.verify(token, process.env.JWT_SECRET, { issuer:'manarat-al-islam' }); next(); }
  catch { return res.status(401).json({ error:'جلسة الدخول غير صالحة. سجل الدخول مرة أخرى.' }); }
}
const merchantOnly = (req,res,next) => req.user?.role === 'merchant' ? next() : res.status(403).json({ error:'هذه الصفحة مخصصة للتاجر.' });
const validEmail = s => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);
const validPhone = s => /^\+?[0-9 ()-]{8,20}$/.test(s);

async function initialize() {
  const required = {
    admin_users: ['id','password_hash','role','is_active'],
    products: ['id','name','slug','description','category_id','price','stock_quantity','status'],
    categories: ['id','name','slug'],
    product_images: ['id','product_id','image_url','sort_order'],
    customers: ['id','full_name','phone','address','city'],
    orders: ['id','order_number','customer_id','customer_name','customer_phone','shipping_address','subtotal','total','status','customer_note'],
    order_items: ['id','order_id','product_id','product_name','unit_price','quantity','line_total']
  };
  const { rows } = await pool.query(
    `SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema=current_schema() AND table_name=ANY($1::text[])`,
    [Object.keys(required)]
  );
  const found = new Map();
  for (const r of rows) { if(!found.has(r.table_name)) found.set(r.table_name,new Set()); found.get(r.table_name).add(r.column_name); }
  const missing=[];
  for (const [table,cols] of Object.entries(required)) for(const col of cols) if(!found.get(table)?.has(col)) missing.push(table+'.'+col);
  if(missing.length) throw new Error('Existing-store schema mismatch: '+missing.join(', '));
  await pool.query('SELECT 1');
}

app.get('/', (_req,res)=>res.sendFile(path.join(publicDir,'index.html')));
app.get(['/admin','/merchant'], (_req,res)=>res.sendFile(path.join(publicDir,'admin.html')));
app.get('/api/health', asyncRoute(async (_req,res)=>{ await pool.query('SELECT 1'); res.json({ ok:true, service:'منارة الإسلام - STORY API', database:'connected' }); }));

app.get('/api/store-config', (_req,res)=>{const phone=clean(process.env.STORE_WHATSAPP).replace(/\D/g,'');res.set('Cache-Control','no-store');res.json({name:'منارة الإسلام',whatsapp:phone});});

async function verifyAdminPassword(password, stored) {
  const parts=String(stored||'').split(':');
  if(parts.length!==2 || !/^[a-f0-9]{32}$/i.test(parts[0]) || !/^[a-f0-9]{128}$/i.test(parts[1])) return false;
  const actual=await scrypt(password,parts[0],64);
  const expected=Buffer.from(parts[1],'hex');
  return actual.length===expected.length && crypto.timingSafeEqual(actual,expected);
}
app.post('/api/auth/login',asyncRoute(async(req,res)=>{
  const identifier=clean(req.body.email||req.body.phone),password=String(req.body.password||'');
  if(!identifier||!password||password.length>256)return res.status(400).json({error:'اكتب بيانات الدخول بشكل صحيح.'});
  const digits=identifier.replace(/\D/g,'');
  const {rows}=await pool.query(
    `SELECT id,email,phone,display_name,password_hash,role,is_active
       FROM admin_users
      WHERE is_active=true AND (lower(coalesce(email,''))=lower($1) OR ($2<>'' AND regexp_replace(coalesce(phone,''),'[^0-9]','','g')=$2))
      LIMIT 1`,
    [identifier,digits]
  );
  const user=rows[0];
  if(!user || !(await verifyAdminPassword(password,user.password_hash))) return res.status(401).json({error:'بيانات الدخول غير صحيحة.'});
  res.set('Cache-Control','no-store');
  res.json({token:sign({id:user.id,role:'merchant',name:user.display_name}),user:{id:user.id,name:user.display_name,email:user.email,phone:user.phone,role:'merchant'}});
}));
app.get('/api/auth/me',auth,asyncRoute(async(req,res)=>{
  const {rows}=await pool.query('SELECT id,email,phone,display_name AS name,role FROM admin_users WHERE id=$1 AND is_active=true',[req.user.sub]);
  if(!rows[0])return res.status(401).json({error:'الحساب غير موجود أو موقوف.'});
  res.json({user:{...rows[0],role:'merchant'}});
}));

async function resolveCategoryId(name){
  const value=clean(name);
  if(!value)return null;
  const slug=value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu,'-').replace(/^-|-$/g,'') || 'category';
  const {rows}=await pool.query(
    `INSERT INTO categories(name,slug) VALUES($1,$2)
     ON CONFLICT(name) DO UPDATE SET is_active=true,updated_at=NOW()
     RETURNING id`,
    [value,slug+'-'+crypto.randomBytes(3).toString('hex')]
  );
  return rows[0].id;
}
async function normalizeProductImage(value){
  const raw=String(value||'').trim();
  if(!raw)return null;
  if(/^https:\/\//i.test(raw))return raw;
  const match=raw.match(/^data:image\/(png|jpeg|webp);base64,([a-z0-9+/=]+)$/i);
  if(!match)throw Object.assign(new Error('رابط الصورة غير صالح.'),{status:400});
  if(!process.env.BLOB_READ_WRITE_TOKEN)throw Object.assign(new Error('رفع الصور غير مفعّل على الاستضافة حالياً.'),{status:503});
  const buffer=Buffer.from(match[2],'base64');
  if(buffer.length>5*1024*1024)throw Object.assign(new Error('حجم الصورة أكبر من 5 ميجابايت.'),{status:413});
  const ext=match[1].toLowerCase()==='jpeg'?'jpg':match[1].toLowerCase();
  const blob=await put('manarat-products/'+crypto.randomUUID()+'.'+ext,buffer,{access:'public',contentType:'image/'+(ext==='jpg'?'jpeg':ext),addRandomSuffix:false,token:process.env.BLOB_READ_WRITE_TOKEN});
  return blob.url;
}
async function productRows(where='p.status=\'active\'',params=[]){
 const {rows}=await pool.query(
  `SELECT p.id,p.name,p.description AS "desc",COALESCE(c.name,'') AS category,p.price::float AS price,
          COALESCE((SELECT pi.image_url FROM product_images pi WHERE pi.product_id=p.id ORDER BY pi.sort_order,pi.id LIMIT 1),'') AS img,
          p.stock_quantity,p.status
     FROM products p LEFT JOIN categories c ON c.id=p.category_id
    WHERE ${where} ORDER BY p.featured DESC,p.created_at DESC`,params);
 return rows;
}
app.get('/api/products',asyncRoute(async(req,res)=>{
 const all=req.query.all==='1';
 if(all){
   const token=(req.headers.authorization||'').replace(/^Bearer\s+/i,'');
   let payload;try{payload=jwt.verify(token,JWT_SECRET,{issuer:'manarat-al-islam'});}catch{}
   if(payload?.role!=='merchant')return res.status(401).json({error:'سجل دخول الإدارة أولاً.'});
   const admin=await pool.query('SELECT id FROM admin_users WHERE id=$1 AND is_active=true',[payload.sub]);
   if(!admin.rowCount)return res.status(401).json({error:'الحساب غير متاح.'});
   return res.json({products:await productRows('TRUE')});
 }
 res.set('Cache-Control','no-store');
 res.json({products:await productRows()});
}));
app.post('/api/products',auth,merchantOnly,asyncRoute(async(req,res)=>{
 const {name,description='',category,price,image=''}=req.body||{},n=clean(name),c=clean(category),p=Number(price);
 if(n.length<2||n.length>120||!c||c.length>80||!Number.isFinite(p)||p<0)return res.status(400).json({error:'راجع بيانات المنتج والسعر والقسم.'});
 const categoryId=await resolveCategoryId(c),img=await normalizeProductImage(image);
 const slug=n.toLowerCase().replace(/[^\p{L}\p{N}]+/gu,'-').replace(/^-|-$/g,'')+'-'+crypto.randomBytes(4).toString('hex');
 const client=await pool.connect();
 try{await client.query('BEGIN');
  const {rows}=await client.query(`INSERT INTO products(name,slug,description,category_id,price,status)
    VALUES($1,$2,$3,$4,$5,'active') RETURNING id`,[n,slug,clean(description).slice(0,500),categoryId,p]);
  if(img)await client.query('INSERT INTO product_images(product_id,image_url,alt_text,sort_order) VALUES($1,$2,$3,0)',[rows[0].id,img,n]);
  await client.query('COMMIT');
  res.status(201).json({product:(await productRows('p.id=$1',[rows[0].id]))[0]});
 }catch(e){await client.query('ROLLBACK');throw e;}finally{client.release();}
}));
app.put('/api/products/:id',auth,merchantOnly,asyncRoute(async(req,res)=>{
 const id=Number(req.params.id),{name,description='',category,price,image}=req.body||{},n=clean(name),c=clean(category),p=Number(price);
 if(!Number.isSafeInteger(id)||n.length<2||n.length>120||!c||c.length>80||!Number.isFinite(p)||p<0)return res.status(400).json({error:'راجع بيانات المنتج.'});
 const categoryId=await resolveCategoryId(c),img=image===undefined?undefined:await normalizeProductImage(image);
 const client=await pool.connect();
 try{await client.query('BEGIN');
  const u=await client.query(`UPDATE products SET name=$1,description=$2,category_id=$3,price=$4,updated_at=NOW() WHERE id=$5 AND status<>'archived' RETURNING id`,[n,clean(description).slice(0,500),categoryId,p,id]);
  if(!u.rowCount){await client.query('ROLLBACK');return res.status(404).json({error:'المنتج غير موجود.'});}
  if(img!==undefined){await client.query('DELETE FROM product_images WHERE product_id=$1',[id]);if(img)await client.query('INSERT INTO product_images(product_id,image_url,alt_text,sort_order) VALUES($1,$2,$3,0)',[id,img,n]);}
  await client.query('COMMIT');res.json({product:(await productRows('p.id=$1',[id]))[0]});
 }catch(e){await client.query('ROLLBACK');throw e;}finally{client.release();}
}));
app.delete('/api/products/:id',auth,merchantOnly,asyncRoute(async(req,res)=>{
 const id=Number(req.params.id);if(!Number.isSafeInteger(id))return res.status(400).json({error:'رقم المنتج غير صحيح.'});
 const r=await pool.query(`UPDATE products SET status='archived',updated_at=NOW() WHERE id=$1 AND status<>'archived'`,[id]);
 if(!r.rowCount)return res.status(404).json({error:'المنتج غير موجود.'});
 res.json({ok:true});
}));

app.post('/api/orders',asyncRoute(async(req,res)=>{
 const {name,phone,address,notes='',items}=req.body||{},customerName=clean(name),customerPhone=clean(phone),deliveryAddress=clean(address);
 const digits=customerPhone.replace(/\D/g,''),local=digits.startsWith('20')?digits.slice(2):digits,normalized=local.startsWith('0')?local.slice(1):local;
 if(customerName.length<2||customerName.length>100)return res.status(400).json({error:'اكتب اسم العميل بشكل صحيح.'});
 if(!/^1[0125][0-9]{8}$/.test(normalized))return res.status(400).json({error:'رقم الهاتف المصري غير صحيح.'});
 if(deliveryAddress.length<5||deliveryAddress.length>500)return res.status(400).json({error:'اكتب عنوان التوصيل بالتفصيل.'});
 if(!Array.isArray(items)||!items.length||items.length>50)return res.status(400).json({error:'السلة فارغة أو عدد المنتجات غير صالح.'});
 const ids=[...new Set(items.map(x=>Number(x?.id)))];if(ids.some(x=>!Number.isSafeInteger(x)||x<=0))return res.status(400).json({error:'أحد المنتجات غير صالح.'});
 const client=await pool.connect();
 try{
  await client.query('BEGIN');
  const {rows:ps}=await client.query(`SELECT p.id,p.name,p.price::float AS price FROM products p WHERE p.status='active' AND p.id=ANY($1::bigint[]) FOR UPDATE`,[ids]);
  if(ps.length!==ids.length){await client.query('ROLLBACK');return res.status(400).json({error:'أحد المنتجات لم يعد متاحاً.'});}
  const byId=new Map(ps.map(p=>[Number(p.id),p]));let subtotal=0;const lines=[];
  for(const item of items){const p=byId.get(Number(item.id)),qty=Number(item.qty);if(!p||!Number.isInteger(qty)||qty<1||qty>99){await client.query('ROLLBACK');return res.status(400).json({error:'كمية المنتج غير صحيحة.'});}const line=p.price*qty;subtotal+=line;lines.push({...p,qty,line});}
  const customer=await client.query(`INSERT INTO customers(full_name,phone,address,city,notes) VALUES($1,$2,$3,'',$4)
    ON CONFLICT(phone) DO UPDATE SET full_name=EXCLUDED.full_name,address=EXCLUDED.address,notes=EXCLUDED.notes RETURNING id`,
    [customerName,customerPhone,deliveryAddress,clean(notes).slice(0,500)]);
  const orderNumber='MIS-'+Date.now().toString(36).toUpperCase()+'-'+crypto.randomBytes(3).toString('hex').toUpperCase();
  const inserted=await client.query(`INSERT INTO orders(order_number,customer_id,customer_name,customer_phone,shipping_address,subtotal,total,customer_note)
    VALUES($1,$2,$3,$4,$5,$6,$6,$7) RETURNING id,order_number,status,total::float AS total,created_at`,
    [orderNumber,customer.rows[0].id,customerName,customerPhone,deliveryAddress,subtotal,clean(notes).slice(0,500)]);
  const order=inserted.rows[0];
  for(const p of lines)await client.query('INSERT INTO order_items(order_id,product_id,product_name,unit_price,quantity,line_total) VALUES($1,$2,$3,$4,$5,$6)',[order.id,p.id,p.name,p.price,p.qty,p.line]);
  await client.query('COMMIT');
  res.status(201).json({ok:true,message:'تم تسجيل الطلب بنجاح.',order:{id:order.id,code:order.order_number,status:'new',total:Number(order.total),items:lines.map(p=>({id:p.id,name:p.name,price:p.price,qty:p.qty}))}});
 }catch(e){await client.query('ROLLBACK');throw e;}finally{client.release();}
}));
app.get('/api/orders/track',rateLimit({windowMs:15*60*1000,limit:8,standardHeaders:'draft-7',legacyHeaders:false}),asyncRoute(async(req,res)=>{
 const digits=clean(req.query.phone).replace(/\D/g,''),local=digits.startsWith('20')?digits.slice(2):digits,normalized=local.startsWith('0')?local.slice(1):local;
 if(!/^1[0125][0-9]{8}$/.test(normalized))return res.status(400).json({error:'اكتب رقم موبايل مصري صحيح.'});
 const {rows}=await pool.query(`SELECT o.order_number AS code,o.customer_name AS name,
  CASE o.status WHEN 'pending' THEN 'new' WHEN 'confirmed' THEN 'preparing' WHEN 'processing' THEN 'preparing' WHEN 'shipped' THEN 'preparing' ELSE o.status END AS status,
  o.total::float AS total,o.created_at AS "createdAt",
  COALESCE(json_agg(json_build_object('name',i.product_name,'quantity',i.quantity)) FILTER(WHERE i.id IS NOT NULL),'[]') AS items
  FROM orders o LEFT JOIN order_items i ON i.order_id=o.id
  WHERE regexp_replace(o.customer_phone,'[^0-9]','','g') IN ($1,$2,$3)
  GROUP BY o.id ORDER BY o.created_at DESC LIMIT 10`,[normalized,'0'+normalized,'20'+normalized]);
 res.set('Cache-Control','no-store');res.json({orders:rows});
}));
app.get('/api/orders',auth,merchantOnly,asyncRoute(async(_req,res)=>{
 const {rows}=await pool.query(`SELECT o.id,o.order_number AS code,o.customer_name AS name,o.customer_phone AS phone,
  o.shipping_address AS address,o.customer_note AS notes,
  CASE o.status WHEN 'pending' THEN 'new' WHEN 'confirmed' THEN 'new' WHEN 'processing' THEN 'preparing' WHEN 'shipped' THEN 'preparing' ELSE o.status END AS status,
  o.total::float AS total,o.created_at AS "createdAt",
  COALESCE(json_agg(json_build_object('id',i.product_id,'name',i.product_name,'price',i.unit_price::float,'qty',i.quantity)) FILTER(WHERE i.id IS NOT NULL),'[]') AS items
  FROM orders o LEFT JOIN order_items i ON i.order_id=o.id GROUP BY o.id ORDER BY o.created_at DESC`);
 res.json({orders:rows});
}));
app.patch('/api/orders/:id/status',auth,merchantOnly,asyncRoute(async(req,res)=>{
 const id=Number(req.params.id),status=clean(req.body.status);
 const map={new:'pending',preparing:'processing',delivered:'delivered',cancelled:'cancelled'};
 if(!Number.isSafeInteger(id)||!map[status])return res.status(400).json({error:'حالة الطلب غير صحيحة.'});
 const {rows}=await pool.query('UPDATE orders SET status=$1,updated_at=NOW() WHERE id=$2 RETURNING id,order_number AS code,status,total::float AS total',[map[status],id]);
 if(!rows[0])return res.status(404).json({error:'الطلب غير موجود.'});
 rows[0].status=status;res.json({order:rows[0]});
}));
app.delete('/api/orders/:id',auth,merchantOnly,asyncRoute(async(req,res)=>{
 res.status(409).json({error:'لا نحذف الطلبات حتى لا يضيع سجل العملاء. غيّر حالة الطلب إلى ملغي بدلاً من حذفه.'});
}));
app.get('/api/admin/stats',auth,merchantOnly,asyncRoute(async(_req,res)=>{
 const {rows}=await pool.query(`SELECT COUNT(*)::int AS all_orders,
  COUNT(*) FILTER(WHERE status IN ('pending','confirmed'))::int AS new_orders,
  COUNT(*) FILTER(WHERE status IN ('processing','shipped'))::int AS preparing_orders,
  COUNT(*) FILTER(WHERE status='delivered')::int AS delivered_orders,
  COALESCE(SUM(total) FILTER(WHERE status='delivered'),0)::float AS delivered_sales,
  (SELECT COUNT(*)::int FROM products WHERE status='active') AS products_count,
  (SELECT COUNT(*)::int FROM customers) AS customers_count FROM orders`);
 res.json({stats:rows[0]});
}));

app.get('/api/products',asyncRoute(async(_req,res)=>{const {rows}=await pool.query('SELECT id,name,description AS desc,category,price::float AS price,image AS img FROM products WHERE active=true ORDER BY created_at DESC');res.json({products:rows});}));
app.post('/api/products',auth,merchantOnly,asyncRoute(async(req,res)=>{const {name,description='',category,price,image=''}=req.body;const n=clean(name),c=clean(category),p=Number(price),img=String(image||'');if(n.length<2||n.length>120||!c||c.length>50||!Number.isFinite(p)||p<0||img.length>10_800_000)return res.status(400).json({error:'راجع بيانات المنتج والصورة.'});const {rows}=await pool.query('INSERT INTO products(name,description,category,price,image) VALUES($1,$2,$3,$4,$5) RETURNING id,name,description AS desc,category,price::float AS price,image AS img',[n,clean(description).slice(0,500),c,p,img]);res.status(201).json({product:rows[0]});}));
app.put('/api/products/:id',auth,merchantOnly,asyncRoute(async(req,res)=>{const id=Number(req.params.id),{name,description='',category,price,image=''}=req.body,n=clean(name),c=clean(category),p=Number(price),img=String(image||'');if(!Number.isSafeInteger(id)||n.length<2||n.length>120||!c||c.length>50||!Number.isFinite(p)||p<0||img.length>10_800_000)return res.status(400).json({error:'راجع بيانات المنتج.'});const {rows}=await pool.query('UPDATE products SET name=$1,description=$2,category=$3,price=$4,image=$5,updated_at=NOW() WHERE id=$6 AND active=true RETURNING id,name,description AS desc,category,price::float AS price,image AS img',[n,clean(description).slice(0,500),c,p,img,id]);if(!rows[0])return res.status(404).json({error:'المنتج غير موجود.'});res.json({product:rows[0]});}));
app.delete('/api/products/:id',auth,merchantOnly,asyncRoute(async(req,res)=>{const id=Number(req.params.id);const result=await pool.query('UPDATE products SET active=false,updated_at=NOW() WHERE id=$1 AND active=true',[id]);if(!result.rowCount)return res.status(404).json({error:'المنتج غير موجود.'});res.json({ok:true});}));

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
  let customerId=null;const token=(req.headers.authorization||'').replace(/^Bearer\s+/i,'');if(token){try{const payload=jwt.verify(token,process.env.JWT_SECRET,{issuer:'manarat-al-islam'});if(payload.role==='customer')customerId=Number(payload.sub);}catch{}}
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
    const code='AT-'+crypto.randomBytes(5).toString('hex').toUpperCase();
    const inserted=await client.query(`INSERT INTO orders(order_code,customer_id,customer_name,customer_phone,address,notes,total) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id,order_code,status,total::float AS total,created_at`,[code,customerId,customerName,customerPhone,deliveryAddress,clean(notes).slice(0,500),total]);
    const order=inserted.rows[0];
    for(const p of normalized)await client.query('INSERT INTO order_items(order_id,product_id,product_name,unit_price,quantity,line_total) VALUES($1,$2,$3,$4,$5,$6)',[order.id,p.id,p.name,p.price,p.qty,p.line]);
    await client.query('COMMIT');
    res.set('Cache-Control','no-store');
    res.status(201).json({ok:true,message:'تم تسجيل الطلب بنجاح.',order:{...order,code:order.order_code,items:normalized.map(p=>({id:p.id,name:p.name,price:p.price,qty:p.qty}))}});
  }catch(e){await client.query('ROLLBACK');console.error('ORDER_CREATE_FAILED',e?.code||'unknown',e?.message||'');throw e;}finally{client.release();}
}));
app.get('/api/orders/track',rateLimit({windowMs:15*60*1000,limit:8,standardHeaders:'draft-7',legacyHeaders:false}),asyncRoute(async(req,res)=>{const digits=clean(req.query.phone).replace(/\D/g,'');const local=digits.startsWith('20')?digits.slice(2):digits;const normalized=local.startsWith('0')?local.slice(1):local;if(!/^1[0125][0-9]{8}$/.test(normalized))return res.status(400).json({error:'اكتب رقم موبايل مصري صحيح.'});const {rows}=await pool.query(`SELECT o.order_code AS code,o.customer_name AS name,o.status,o.total::float AS total,o.created_at AS "createdAt",COALESCE(json_agg(json_build_object('name',i.product_name,'quantity',i.quantity)) FILTER(WHERE i.id IS NOT NULL),'[]') AS items FROM orders o LEFT JOIN order_items i ON i.order_id=o.id WHERE regexp_replace(o.customer_phone,'[^0-9]','','g') IN ($1,$2,$3) GROUP BY o.id ORDER BY o.created_at DESC LIMIT 10`,[normalized,'0'+normalized,'20'+normalized]);res.set('Cache-Control','no-store');res.json({orders:rows});}));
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
app.delete('/api/orders/:id',auth,merchantOnly,asyncRoute(async(req,res)=>{const result=await pool.query('DELETE FROM orders WHERE id=$1',[Number(req.params.id)]);if(!result.rowCount)return res.status(404).json({error:'الطلب غير موجود.'});res.json({ok:true});}));
app.get('/api/admin/stats',auth,merchantOnly,asyncRoute(async(_req,res)=>{const {rows}=await pool.query(`SELECT COUNT(*)::int AS all_orders,COUNT(*) FILTER(WHERE status='new')::int AS new_orders,COUNT(*) FILTER(WHERE status='preparing')::int AS preparing_orders,COUNT(*) FILTER(WHERE status='delivered')::int AS delivered_orders,COALESCE(SUM(total) FILTER(WHERE status='delivered'),0)::float AS delivered_sales,(SELECT COUNT(*)::int FROM products WHERE active=true) AS products_count,(SELECT COUNT(*)::int FROM users WHERE role='customer') AS customers_count FROM orders`);res.json({stats:rows[0]});}));

app.use((req,res)=>res.status(404).json({error:'المسار غير موجود.'}));
app.use((err,_req,res,_next)=>{console.error(err);if(err.message==='Origin not allowed by CORS')return res.status(403).json({error:'المصدر غير مسموح.'});res.status(500).json({error:'حدث خطأ في الخادم. حاول مرة أخرى.'});});
const port=Number(process.env.PORT)||3000;
initialize().then(()=>app.listen(port,'0.0.0.0',()=>console.log(`منارة الإسلام API listening on ${port}`))).catch(err=>{console.error('Database initialization failed:',err);process.exit(1);});
