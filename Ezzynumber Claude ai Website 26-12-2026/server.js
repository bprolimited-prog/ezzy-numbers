require('dotenv').config();
const express = require('express');
const session = require('cookie-session');
const helmet = require('helmet');
const path = require('path');
const crypto = require('crypto');
const fs = require('fs');

const env = process.env;
const hasDb = Boolean(env.DATABASE_URL);
const hasStripe = Boolean(env.STRIPE_SECRET_KEY);

let db = null;
if (hasDb) {
  const { Pool } = require('pg');
  db = new Pool({ connectionString: env.DATABASE_URL });
  db.on('error', (e) => console.error(e.message));
}

const stripe = hasStripe ? require('stripe')(env.STRIPE_SECRET_KEY) : null;
const SESSION_SECRET = env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const ADMIN_PASSWORD = env.ADMIN_PASSWORD || '';
const BASE = (env.BASE_URL || env.RENDER_EXTERNAL_URL || `http://localhost:${env.PORT || 3000}`).replace(/\/$/, '');

const mem = {
  nextProductId: 1,
  nextOrderId: 1,
  products: [],
  orders: [],
  settings: {
    whatsapp: env.WHATSAPP_NUMBER || '447000000000',
    email: 'help@ezzynumbers.co.uk',
    delivery: 'Free Royal Mail Tracked 24',
  },
};

function loadSeedProducts() {
  try {
    const seedPath = path.join(__dirname, 'data', 'seed.json');
    if (!fs.existsSync(seedPath)) return [];
    const raw = JSON.parse(fs.readFileSync(seedPath, 'utf8'));
    return Array.isArray(raw) ? raw : [];
  } catch (e) {
    console.warn('Could not load seed.json:', e.message);
    return [];
  }
}

async function q(sql, args = []) {
  if (hasDb) return (await db.query(sql, args)).rows;

  if (sql.includes('reserved_until<now()')) {
    const now = Date.now();
    for (const p of mem.products) {
      if (p.status === 'reserved' && p.reserved_until && p.reserved_until < now) {
        p.status = 'available';
        p.reserved_until = null;
      }
    }
    return [];
  }
  if (sql.startsWith('SELECT key,value FROM settings')) {
    return Object.entries(mem.settings).map(([key, value]) => ({ key, value }));
  }
  if (sql.startsWith('UPDATE settings SET value=')) {
    mem.settings[args[1]] = String(args[0] || '');
    return [];
  }
  if (sql.includes('LIMIT 6')) {
    return mem.products
      .filter((p) => p.status === 'available')
      .sort((a, b) => Number(b.vip) - Number(a.vip) || Number(a.price) - Number(b.price))
      .slice(0, 6);
  }
  if (sql.startsWith('SELECT * FROM products ORDER BY id DESC')) {
    return [...mem.products].sort((a, b) => b.id - a.id);
  }
  if (sql.startsWith('SELECT * FROM orders ORDER BY id DESC LIMIT 30')) {
    return [...mem.orders].sort((a, b) => b.id - a.id).slice(0, 30);
  }
  if (sql.includes('count(*) total')) {
    return [{
      total: mem.products.length,
      available: mem.products.filter((p) => p.status === 'available').length,
      sold: mem.products.filter((p) => p.status === 'sold').length,
      vip: mem.products.filter((p) => p.vip && p.status === 'available').length,
    }];
  }
  if (sql.startsWith('INSERT INTO products')) {
    const [number, network, price, category, vip] = args;
    if (mem.products.some((p) => p.number === number)) return [];
    const row = { id: mem.nextProductId++, number, network, price: Number(price), category, vip: Boolean(vip), status: 'available', reserved_until: null };
    mem.products.push(row);
    return [row];
  }
  if (sql.startsWith('DELETE FROM products WHERE id=')) {
    mem.products = mem.products.filter((p) => p.id !== args[0]);
    return [];
  }
  if (sql.startsWith('UPDATE products SET status=$1,reserved_until=NULL WHERE id=')) {
    const p = mem.products.find((x) => x.id === args[1]);
    if (p) { p.status = args[0]; p.reserved_until = null; }
    return [];
  }
  if (sql.startsWith('UPDATE products SET price=$1 WHERE id=')) {
    const p = mem.products.find((x) => x.id === args[1]);
    if (p) p.price = Number(args[0]);
    return [];
  }
  return [];
}

const app = express();
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.set('trust proxy', 1);
app.use(helmet({ contentSecurityPolicy: false }));

const wrap = (f) => (req, res, next) => Promise.resolve(f(req, res, next)).catch(next);
const release = () => q("UPDATE products SET status='available',reserved_until=NULL WHERE status='reserved' AND reserved_until<now()");

async function mail(to, subject, text) {
  if (!env.RESEND_API_KEY) return console.log('Email not set up, skipped:', subject);
  try {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + env.RESEND_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: 'Ezzy Numbers <orders@ezzynumbers.co.uk>', to, reply_to: 'help@ezzynumbers.co.uk', subject, text }),
    });
    if (!r.ok) console.error('Email failed:', await r.text());
  } catch (e) {
    console.error('Email failed:', e.message);
  }
}

app.post('/stripe/webhook', express.raw({ type: 'application/json' }), wrap(async (req, res) => {
  if (!stripe || !env.STRIPE_WEBHOOK_SECRET) return res.status(503).send('Stripe webhook not configured');
  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], env.STRIPE_WEBHOOK_SECRET);
  } catch {
    return res.status(400).send('Bad signature');
  }
  const s = event.data.object;
  if (event.type === 'checkout.session.completed' && s.payment_status === 'paid') {
    const ship = s.collected_information?.shipping_details || s.shipping_details;
    const c = s.customer_details || {};
    const address = ship ? [ship.name, ...Object.values(ship.address || {})].filter(Boolean).join(', ') : '';
    const [o] = await q(
      `WITH o AS (UPDATE orders SET payment_status='paid',customer_name=$2,email=$3,phone=$4,address=$5 WHERE stripe_session=$1 AND payment_status<>'paid' RETURNING *),
       p AS (UPDATE products SET status='sold',reserved_until=NULL FROM o WHERE products.id=o.product_id) SELECT * FROM o`,
      [s.id, c.name || '', c.email || '', c.phone || '', address]
    );
    if (o) {
      const info = `Order #${o.id}\nNumber: ${o.number}\nPaid: £${Number(o.price).toFixed(2)}`;
      await mail('orders@ezzynumbers.co.uk', 'New paid order #' + o.id, `${info}\n\n${o.customer_name}\n${o.email}\n${o.phone}\n${o.address}`);
      if (o.email) await mail(o.email, 'Your Ezzy Numbers order #' + o.id, `Thank you for your order.\n\n${info}\n\nQuestions? help@ezzynumbers.co.uk`);
    }
  }
  if (event.type === 'checkout.session.expired') await cancel('stripe_session', s.id);
  res.json({ received: true });
}));

async function cancel(col, val) {
  if (!hasDb) {
    const o = mem.orders.find((x) => x[col] === val && x.payment_status === 'pending');
    if (o) {
      o.payment_status = 'cancelled';
      const p = mem.products.find((x) => x.id === o.product_id);
      if (p && p.status === 'reserved') { p.status = 'available'; p.reserved_until = null; }
    }
    return;
  }
  await q(
    `WITH o AS (UPDATE orders SET payment_status='cancelled' WHERE ${col}=$1 AND payment_status='pending' RETURNING product_id)
     UPDATE products SET status='available',reserved_until=NULL FROM o WHERE products.id=o.product_id AND status='reserved'`,
    [val]
  );
}

app.use(express.urlencoded({ extended: false }), express.json(), express.static(path.join(__dirname, 'public')));
app.use(session({ name: 'ezzy', secret: SESSION_SECRET, httpOnly: true, sameSite: 'lax', secure: env.NODE_ENV === 'production', maxAge: 8 * 3600e3 }));

const settings = async () => Object.fromEntries((await q('SELECT key,value FROM settings')).map((x) => [x.key, x.value]));
const admin = (req, res, next) => (req.session.admin ? next() : res.redirect('/admin/login'));

app.get('/', wrap(async (req, res) => {
  await release();
  res.render('home', {
    products: await q("SELECT * FROM products WHERE status='available' ORDER BY vip DESC,price LIMIT 6"),
    settings: await settings(),
  });
}));

app.get('/api/products', wrap(async (req, res) => {
  await release();
  const { q: term = '', network = 'All', category = 'All', sort } = req.query;
  if (!hasDb) {
    const cleanTerm = String(term).replace(/\s/g, '');
    let list = mem.products.filter((p) => p.status === 'available');
    if (cleanTerm) list = list.filter((p) => String(p.number).replace(/\s/g, '').includes(cleanTerm));
    if (network !== 'All') list = list.filter((p) => p.network === network);
    if (category === 'VIP') list = list.filter((p) => p.vip || p.category === 'VIP');
    else if (category !== 'All') list = list.filter((p) => p.category === category);
    list.sort((a, b) => sort === 'low' ? Number(a.price) - Number(b.price) : sort === 'high' ? Number(b.price) - Number(a.price) : Number(b.vip) - Number(a.vip) || b.id - a.id);
    return res.json(list);
  }
  const a = [];
  let sql = "SELECT * FROM products WHERE status='available'";
  const add = (cond, v) => { a.push(v); sql += ' AND ' + cond + '$' + a.length; };
  if (term) add("replace(number,' ','') LIKE ", '%' + String(term).replace(/\s/g, '') + '%');
  if (network !== 'All') add('network=', network);
  if (category === 'VIP') sql += " AND (vip OR category='VIP')";
  else if (category !== 'All') add('category=', category);
  sql += ' ORDER BY ' + (sort === 'low' ? 'price' : sort === 'high' ? 'price DESC' : 'vip DESC,id DESC');
  res.json(await q(sql, a));
}));

app.post('/api/checkout', wrap(async (req, res) => {
  if (!stripe) return res.status(503).json({ error: 'Online checkout is temporarily unavailable.' });
  const id = parseInt(req.body.productId, 10);
  if (!id) return res.status(400).json({ error: 'Invalid number.' });
  await release();
  if (!hasDb) {
    const p = mem.products.find((x) => x.id === id && x.status === 'available');
    if (!p) return res.status(409).json({ error: 'This number is no longer available.' });
    p.status = 'reserved';
    p.reserved_until = Date.now() + 45 * 60 * 1000;
    const token = crypto.randomUUID();
    try {
      const s = await stripe.checkout.sessions.create({
        mode: 'payment',
        payment_method_types: ['card'],
        line_items: [{ quantity: 1, price_data: { currency: 'gbp', unit_amount: Math.round(Number(p.price) * 100), product_data: { name: 'PAYG SIM ' + p.number, description: p.network } } }],
        shipping_address_collection: { allowed_countries: ['GB'] },
        phone_number_collection: { enabled: true },
        expires_at: Math.floor(Date.now() / 1000) + 31 * 60,
        success_url: BASE + '/success',
        cancel_url: BASE + '/cancel?t=' + token,
      });
      mem.orders.push({ id: mem.nextOrderId++, product_id: p.id, number: p.number, price: p.price, stripe_session: s.id, token, payment_status: 'pending', order_status: 'new' });
      return res.json({ url: s.url });
    } catch (e) {
      p.status = 'available';
      p.reserved_until = null;
      throw e;
    }
  }
  const [p] = await q("UPDATE products SET status='reserved',reserved_until=now()+interval '45 minutes' WHERE id=$1 AND status='available' RETURNING *", [id]);
  if (!p) return res.status(409).json({ error: 'This number is no longer available.' });
  const token = crypto.randomUUID();
  try {
    const s = await stripe.checkout.sessions.create({
      mode: 'payment',
      payment_method_types: ['card'],
      line_items: [{ quantity: 1, price_data: { currency: 'gbp', unit_amount: Math.round(p.price * 100), product_data: { name: 'PAYG SIM ' + p.number, description: p.network } } }],
      shipping_address_collection: { allowed_countries: ['GB'] },
      phone_number_collection: { enabled: true },
      expires_at: Math.floor(Date.now() / 1000) + 31 * 60,
      success_url: BASE + '/success',
      cancel_url: BASE + '/cancel?t=' + token,
    });
    await q('INSERT INTO orders(product_id,number,price,stripe_session,token) VALUES($1,$2,$3,$4,$5)', [p.id, p.number, p.price, s.id, token]);
    res.json({ url: s.url });
  } catch (e) {
    await q("UPDATE products SET status='available',reserved_until=NULL WHERE id=$1", [p.id]);
    throw e;
  }
}));

app.get('/cancel', wrap(async (req, res) => {
  const token = String(req.query.t || '');
  const row = hasDb
    ? (await q('SELECT stripe_session FROM orders WHERE token=$1', [token]))[0]
    : mem.orders.find((x) => x.token === token);
  if (row && stripe) {
    try {
      await stripe.checkout.sessions.expire(row.stripe_session);
      await cancel('stripe_session', row.stripe_session);
    } catch (e) {
      console.log(e.message);
    }
  }
  res.redirect('/');
}));

const pages = require('./pages.json');
app.get(['/success', '/delivery', '/returns', '/privacy', '/terms'], (req, res) => res.render('page', pages[req.path.slice(1)]));

let fails = [];
app.get('/admin/login', (req, res) => res.render('admin-login', { error: null }));
app.post('/admin/login', (req, res) => {
  fails = fails.filter((t) => t > Date.now() - 15 * 60e3);
  if (fails.length >= 10) return res.status(429).render('admin-login', { error: 'Too many attempts. Try again in 15 minutes.' });
  if (ADMIN_PASSWORD && req.body.password === ADMIN_PASSWORD) {
    req.session.admin = true;
    return res.redirect('/admin');
  }
  fails.push(Date.now());
  res.status(401).render('admin-login', { error: 'Incorrect password' });
});
app.post('/admin/logout', (req, res) => { req.session = null; res.redirect('/'); });

app.get('/admin', admin, wrap(async (req, res) => {
  const [stats] = await q("SELECT count(*) total,count(*) FILTER (WHERE status='available') available,count(*) FILTER (WHERE status='sold') sold,count(*) FILTER (WHERE vip AND status='available') vip FROM products");
  res.render('admin', { stats, products: await q('SELECT * FROM products ORDER BY id DESC'), orders: await q('SELECT * FROM orders ORDER BY id DESC LIMIT 30'), settings: await settings() });
}));

app.post('/admin/products/add', admin, wrap(async (req, res) => {
  const n = String(req.body.number || '').replace(/\s/g, '');
  const price = Number(req.body.price);
  if (!/^07\d{9}$/.test(n) || !(price >= 1)) return res.status(400).send('Enter a UK number starting 07 and a price of at least £1. <a href="/admin">Back</a>');
  await q('INSERT INTO products(number,network,price,category,vip) VALUES($1,$2,$3,$4,$5) ON CONFLICT (number) DO NOTHING', [n.replace(/^(.{5})(.{3})/, '$1 $2 '), req.body.network, price, req.body.category, req.body.vip === 'on']);
  res.redirect('/admin');
}));

app.post('/admin/products/:id/:action', admin, wrap(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const { action } = req.params;
  if (action === 'delete') await q('DELETE FROM products WHERE id=$1', [id]);
  if (action === 'status' && ['available', 'sold'].includes(req.body.status)) await q('UPDATE products SET status=$1,reserved_until=NULL WHERE id=$2', [req.body.status, id]);
  if (action === 'price' && Number(req.body.price) >= 1) await q('UPDATE products SET price=$1 WHERE id=$2', [Number(req.body.price), id]);
  res.redirect('/admin');
}));

app.post('/admin/settings', admin, wrap(async (req, res) => {
  for (const k of ['whatsapp', 'email', 'delivery']) await q('UPDATE settings SET value=$1 WHERE key=$2', [String(req.body[k] || ''), k]);
  res.redirect('/admin');
}));

app.use((e, req, res, next) => {
  console.error(e);
  res.status(500).json({ error: 'Something went wrong. Please try again.' });
});

async function start() {
  if (hasDb) {
    await db.query(`
      CREATE TABLE IF NOT EXISTS products(id serial PRIMARY KEY,number text UNIQUE NOT NULL,network text NOT NULL,price numeric(10,2) NOT NULL,category text NOT NULL,vip boolean NOT NULL DEFAULT false,status text NOT NULL DEFAULT 'available',reserved_until timestamptz);
      CREATE TABLE IF NOT EXISTS orders(id serial PRIMARY KEY,product_id int,number text,price numeric(10,2),stripe_session text UNIQUE,token text,customer_name text,email text,phone text,address text,payment_status text NOT NULL DEFAULT 'pending',order_status text NOT NULL DEFAULT 'new',created_at timestamptz DEFAULT now());
      CREATE TABLE IF NOT EXISTS settings(key text PRIMARY KEY,value text NOT NULL);
    `);
    for (const [k, v] of Object.entries(mem.settings)) await q('INSERT INTO settings VALUES($1,$2) ON CONFLICT DO NOTHING', [k, v]);
    if (env.SEED_SAMPLES === 'true') {
      for (const p of loadSeedProducts()) await q('INSERT INTO products(number,network,price,category,vip) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING', [p.number, p.network, p.price, p.category, p.vip]);
    }
  } else {
    for (const p of loadSeedProducts()) await q('INSERT INTO products(number,network,price,category,vip) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING', [p.number, p.network, p.price, p.category, p.vip]);
  }
  app.listen(env.PORT || 3000, () => console.log('Ezzy Numbers running at ' + BASE));
}

start().catch((e) => {
  console.error(e);
  process.exit(1);
});
