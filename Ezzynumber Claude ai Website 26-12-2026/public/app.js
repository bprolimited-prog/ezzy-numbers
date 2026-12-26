const productsEl=document.getElementById('products');
const catalog=document.getElementById('catalog');
const modal=document.getElementById('checkout');
let cartCount=0;
function card(p){return `<article class="productCard"><div class="cardTop"><span class="network">${p.network}</span><span class="newtag">${p.vip?'VIP':'Brand New PAYG'}</span></div><div class="number">${p.number}</div><div class="meta">${p.category} · PAYG</div><div class="price">£${Number(p.price).toFixed(2)}</div><small>Free Tracked 24</small><button class="buy" data-id="${p.id}">Buy It Now →</button></article>`}
async function load(){const q=document.getElementById('catalogSearch').value;const network=document.getElementById('network').value;const category=document.getElementById('category').value;const sort=document.getElementById('sort').value;const r=await fetch(`/api/products?q=${encodeURIComponent(q)}&network=${encodeURIComponent(network)}&category=${encodeURIComponent(category)}&sort=${sort}`);const data=await r.json();catalog.innerHTML=data.map(card).join('')||'<div class="empty">No numbers found. Try another pattern.</div>';}
['catalogSearch','network','category','sort'].forEach(id=>document.getElementById(id).addEventListener('input',load));
const go=()=>{load();document.getElementById('numbers').scrollIntoView({behavior:'smooth'})};
document.querySelectorAll('[data-q]').forEach(b=>b.onclick=()=>{const v=b.dataset.q,cat=v==='Business'||v==='VIP';document.getElementById('category').value=cat?v:'All';document.getElementById('catalogSearch').value=cat?'':v;go()});
document.getElementById('searchForm').onsubmit=e=>{e.preventDefault();document.getElementById('catalogSearch').value=document.getElementById('search').value;load();document.getElementById('numbers').scrollIntoView({behavior:'smooth'})};
document.addEventListener('click',async e=>{const btn=e.target.closest('.buy');if(!btn)return;btn.disabled=true;
try{const r=await fetch('/api/checkout',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({productId:btn.dataset.id})});const out=await r.json();if(out.url)return location.assign(out.url);alert(out.error)}catch{alert('Something went wrong. Please try again.')}btn.disabled=false});
load();
