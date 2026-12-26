require('dotenv').config();
const express=require('express'),session=require('cookie-session'),helmet=require('helmet'),path=require('path'),crypto=require('crypto');
const {Pool}=require('pg');
const env=process.env;
for(const k of ['DATABASE_URL','SESSION_SECRET','ADMIN_PASSWORD','STRIPE_SECRET_KEY','STRIPE_WEBHOOK_SECRET']) if(!env[k]){console.error('Missing setting: '+k);process.exit(1);}
const stripe=require('stripe')(env.STRIPE_SECRET_KEY);
const db=new Pool({connectionString:env.DATABASE_URL});
db.on('error',e=>console.error(e.message));
const q=async(sql,args)=>(await db.query(sql,args)).rows;
const BASE=(env.BASE_URL||env.RENDER_EXTERNAL_URL||'http://localhost:3000').replace(/\/$/,'');
const app=express();
app.set('view engine','ejs');app.set('views',path.join(__dirname,'views'));app.set('trust proxy',1);
app.use(helmet({contentSecurityPolicy:false}));
const wrap=f=>(req,res,next)=>f(req,res,next).catch(next);
const release=()=>q("UPDATE products SET status='available',reserved_until=NULL WHERE status='reserved' AND reserved_until<now()");

async function mail(to,subject,text){
  if(!env.RESEND_API_KEY) return console.log('Email not set up, skipped:',subject);
  try{const r=await fetch('https://api.resend.com/emails',{method:'POST',headers:{Authorization:'Bearer '+env.RESEND_API_KEY,'Content-Type':'application/json'},body:JSON.stringify({from:'Ezzy Numbers <orders@ezzynumbers.co.uk>',to,reply_to:'help@ezzynumbers.co.uk',subject,text})});
    if(!r.ok) console.error('Email failed:',await r.text());}catch(e){console.error('Email failed:',e.message);}
}

// Stripe webhook: must stay above express.json()
app.post('/stripe/webhook',express.raw({type:'application/json'}),wrap(async(req,res)=>{
  let event;
  try{event=stripe.webhooks.constructEvent(req.body,req.headers['stripe-signature'],env.STRIPE_WEBHOOK_SECRET);}catch{return res.status(400).send('Bad signature');}
  const s=event.data.object;
  if(event.type==='checkout.session.completed'&&s.payment_status==='paid'){
    const ship=s.collected_information?.shipping_details||s.shipping_details, c=s.customer_details||{};
    const address=ship?[ship.name,...Object.values(ship.address||{})].filter(Boolean).join(', '):'';
    const [o]=await q(`WITH o AS (UPDATE orders SET payment_status='paid',customer_name=$2,email=$3,phone=$4,address=$5 WHERE stripe_session=$1 AND payment_status<>'paid' RETURNING *),
      p AS (UPDATE products SET status='sold',reserved_until=NULL FROM o WHERE products.id=o.product_id) SELECT * FROM o`,[s.id,c.name||'',c.email||'',c.phone||'',address]);
    if(o){
      const info=`Order #${o.id}\nNumber: ${o.number}\nPaid: £${Number(o.price).toFixed(2)}`;
      await mail('orders@ezzynumbers.co.uk','New paid order #'+o.id,`${info}\n\n${o.customer_name}\n${o.email}\n${o.phone}\n${o.address}`);
      if(o.email) await mail(o.email,'Your Ezzy Numbers order #'+o.id,`Thank you for your order.\n\n${info}\n\nQuestions? help@ezzynumbers.co.uk`);
    }
  }
  if(event.type==='checkout.session.expired') await cancel('stripe_session',s.id);
  res.json({received:true});
}));
async function cancel(col,val){ // col is a fixed name from this file, never user input
  await q(`WITH o AS (UPDATE orders SET payment_status='cancelled' WHERE ${col}=$1 AND payment_status='pending' RETURNING product_id)
    UPDATE products SET status='available',reserved_until=NULL FROM o WHERE products.id=o.product_id AND status='reserved'`,[val]);
}

app.use(express.urlencoded({extended:false}),express.json(),express.static(path.join(__dirname,'public')));
app.use(session({name:'ezzy',secret:env.SESSION_SECRET,httpOnly:true,sameSite:'lax',secure:env.NODE_ENV==='production',maxAge:8*3600e3}));
const settings=async()=>Object.fromEntries((await q('SELECT key,value FROM settings')).map(x=>[x.key,x.value]));
const admin=(req,res,next)=>req.session.admin?next():res.redirect('/admin/login');

app.get('/',wrap(async(req,res)=>{await release();res.render('home',{products:await q("SELECT * FROM products WHERE status='available' ORDER BY vip DESC,price LIMIT 6"),settings:await settings()});}));
app.get('/api/products',wrap(async(req,res)=>{
  await release();
  const {q:term='',network='All',category='All',sort}=req.query,a=[];let sql="SELECT * FROM products WHERE status='available'";
  const add=(cond,v)=>{a.push(v);sql+=' AND '+cond+'$'+a.length;};
  if(term) add("replace(number,' ','') LIKE ",'%'+String(term).replace(/\s/g,'')+'%');
  if(network!=='All') add('network=',network);
  if(category==='VIP') sql+=" AND (vip OR category='VIP')"; else if(category!=='All') add('category=',category);
  sql+=' ORDER BY '+(sort==='low'?'price':sort==='high'?'price DESC':'vip DESC,id DESC');
  res.json(await q(sql,a));
}));

app.post('/api/checkout',wrap(async(req,res)=>{
  const id=parseInt(req.body.productId,10);if(!id) return res.status(400).json({error:'Invalid number.'});
  await release();
  const [p]=await q("UPDATE products SET status='reserved',reserved_until=now()+interval '45 minutes' WHERE id=$1 AND status='available' RETURNING *",[id]);
  if(!p) return res.status(409).json({error:'This number is no longer available.'});
  const token=crypto.randomUUID();
  try{
    const s=await stripe.checkout.sessions.create({mode:'payment',payment_method_types:['card'],
      line_items:[{quantity:1,price_data:{currency:'gbp',unit_amount:Math.round(p.price*100),product_data:{name:'PAYG SIM '+p.number,description:p.network}}}],
      shipping_address_collection:{allowed_countries:['GB']},phone_number_collection:{enabled:true},
      expires_at:Math.floor(Date.now()/1000)+31*60,success_url:BASE+'/success',cancel_url:BASE+'/cancel?t='+token});
    await q('INSERT INTO orders(product_id,number,price,stripe_session,token) VALUES($1,$2,$3,$4,$5)',[p.id,p.number,p.price,s.id,token]);
    res.json({url:s.url});
  }catch(e){await q("UPDATE products SET status='available',reserved_until=NULL WHERE id=$1",[p.id]);throw e;}
}));
app.get('/cancel',wrap(async(req,res)=>{
  const [o]=await q('SELECT stripe_session FROM orders WHERE token=$1',[String(req.query.t||'')]);
  if(o){try{await stripe.checkout.sessions.expire(o.stripe_session);await cancel('stripe_session',o.stripe_session);}catch(e){console.log(e.message);}}
  res.redirect('/');
}));
const pages=require('./pages.json');
app.get(['/success','/delivery','/returns','/privacy','/terms'],(req,res)=>res.render('page',pages[req.path.slice(1)]));

let fails=[];
app.get('/admin/login',(req,res)=>res.render('admin-login',{error:null}));
app.post('/admin/login',(req,res)=>{
  fails=fails.filter(t=>t>Date.now()-15*60e3);
  if(fails.length>=10) return res.status(429).render('admin-login',{error:'Too many attempts. Try again in 15 minutes.'});
  if(req.body.password===env.ADMIN_PASSWORD){req.session.admin=true;return res.redirect('/admin');}
  fails.push(Date.now());res.status(401).render('admin-login',{error:'Incorrect password'});
});
app.post('/admin/logout',(req,res)=>{req.session=null;res.redirect('/');});
app.get('/admin',admin,wrap(async(req,res)=>{
  const [stats]=await q("SELECT count(*) total,count(*) FILTER (WHERE status='available') available,count(*) FILTER (WHERE status='sold') sold,count(*) FILTER (WHERE vip AND status='available') vip FROM products");
  res.render('admin',{stats,products:await q('SELECT * FROM products ORDER BY id DESC'),orders:await q('SELECT * FROM orders ORDER BY id DESC LIMIT 30'),settings:await settings()});
}));
app.post('/admin/products/add',admin,wrap(async(req,res)=>{
  const n=String(req.body.number||'').replace(/\s/g,''),price=Number(req.body.price);
  if(!/^07\d{9}$/.test(n)||!(price>=1)) return res.status(400).send('Enter a UK number starting 07 and a price of at least £1. <a href="/admin">Back</a>');
  await q('INSERT INTO products(number,network,price,category,vip) VALUES($1,$2,$3,$4,$5) ON CONFLICT (number) DO NOTHING',[n.replace(/^(.{5})(.{3})/,'$1 $2 '),req.body.network,price,req.body.category,req.body.vip==='on']);
  res.redirect('/admin');
}));
app.post('/admin/products/:id/:action',admin,wrap(async(req,res)=>{
  const id=parseInt(req.params.id,10),{action}=req.params;
  if(action==='delete') await q('DELETE FROM products WHERE id=$1',[id]);
  if(action==='status'&&['available','sold'].includes(req.body.status)) await q('UPDATE products SET status=$1,reserved_until=NULL WHERE id=$2',[req.body.status,id]);
  if(action==='price'&&Number(req.body.price)>=1) await q('UPDATE products SET price=$1 WHERE id=$2',[Number(req.body.price),id]);
  res.redirect('/admin');
}));
app.post('/admin/settings',admin,wrap(async(req,res)=>{
  for(const k of ['whatsapp','email','delivery']) await q('UPDATE settings SET value=$1 WHERE key=$2',[String(req.body[k]||''),k]);
  res.redirect('/admin');
}));
app.use((e,req,res,next)=>{console.error(e);res.status(500).json({error:'Something went wrong. Please try again.'});});

async function start(){
  await db.query(`CREATE TABLE IF NOT EXISTS products(id serial PRIMARY KEY,number text UNIQUE NOT NULL,network text NOT NULL,price numeric(10,2) NOT NULL,category text NOT NULL,vip boolean NOT NULL DEFAULT false,status text NOT NULL DEFAULT 'available',reserved_until timestamptz);
  CREATE TABLE IF NOT EXISTS orders(id serial PRIMARY KEY,product_id int,number text,price numeric(10,2),stripe_session text UNIQUE,token text,customer_name text,email text,phone text,address text,payment_status text NOT NULL DEFAULT 'pending',order_status text NOT NULL DEFAULT 'new',created_at timestamptz DEFAULT now());
  CREATE TABLE IF NOT EXISTS settings(key text PRIMARY KEY,value text NOT NULL);`);
  for(const [k,v] of Object.entries({whatsapp:env.WHATSAPP_NUMBER||'447000000000',email:'help@ezzynumbers.co.uk',delivery:'Free Royal Mail Tracked 24'})) await q('INSERT INTO settings VALUES($1,$2) ON CONFLICT DO NOTHING',[k,v]);
  if(env.SEED_SAMPLES==='true') for(const p of require('./data/seed.json')) await q('INSERT INTO products(number,network,price,category,vip) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING',[p.number,p.network,p.price,p.category,p.vip]);
  app.listen(env.PORT||3000,()=>console.log('Ezzy Numbers running at '+BASE));
}
start().catch(e=>{console.error(e);process.exit(1);});
