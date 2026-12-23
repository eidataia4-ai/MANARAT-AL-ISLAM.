const API_BASE = "";
let products = [];
const $ = s => document.querySelector(s);
let cart = loadCart(), currentFilter = "all";
function loadCart(){try{const v=JSON.parse(localStorage.getItem("alToopCart")||"[]");return Array.isArray(v)?v:[]}catch{return []}}
function saveCart(){localStorage.setItem("alToopCart",JSON.stringify(cart))}
function money(n){return Number(n||0).toLocaleString("en-US")+" ج.م"}
async function loadProducts(){try{const r=await fetch("/api/products"),d=await r.json();if(!r.ok)throw new Error(d.error||"تعذر تحميل المنتجات.");products=(d.products||[]).map(p=>({...p,id:Number(p.id),price:Number(p.price),img:p.img||"",desc:p.desc||""}));renderProducts();renderCart()}catch(e){console.error(e);$("#productsGrid").innerHTML="<p>تعذر الاتصال بالمتجر حالياً. حدّث الصفحة بعد قليل.</p>"}}
function renderProducts(){const q=$("#searchInput").value.trim().toLowerCase(),band=$("#priceFilter").value;let a=products.filter(p=>{const v=Number(p.price)||0,ok=band==="all"||(band==="0-200"&&v<=200)||(band==="200-500"&&v>200&&v<=500)||(band==="500+"&&v>500);return(currentFilter==="all"||p.category===currentFilter)&&(`${p.name} ${p.category}`).toLowerCase().includes(q)&&ok});const sort=$("#sortProducts").value;if(sort==="low")a.sort((x,y)=>x.price-y.price);if(sort==="high")a.sort((x,y)=>y.price-x.price);if(sort==="name")a.sort((x,y)=>x.name.localeCompare(y.name,"ar"));$("#productsGrid").innerHTML=a.map(p=>`<article class="product-card"><div class="product-image"><img loading="lazy" src="${p.img}" alt="${p.name}"><span class="product-tag">${p.category}</span><button class="add-btn" data-add="${p.id}" aria-label="أضف إلى السلة">+</button></div><div class="product-info"><h3>${p.name}</h3><p>${p.desc||""}</p><span class="price">${money(p.price)}</span></div></article>`).join("")||"<p>لا توجد منتجات مطابقة.</p>"}
function addToCart(id){const x=cart.find(p=>p.id===id);x?x.qty++:cart.push({id,qty:1});saveCart();renderCart();openCart()}
function renderCart(){cart=cart.filter(x=>products.some(p=>p.id===x.id)&&x.qty>0);const count=cart.reduce((s,x)=>s+x.qty,0),total=cart.reduce((s,x)=>s+Number(products.find(p=>p.id===x.id).price)*x.qty,0);$("#cartCount").textContent=count;$("#cartUnits").textContent=count;$("#cartSubtotal").textContent=money(total);$("#cartTotal").textContent=money(total);$("#checkoutTotal").textContent=money(total);$("#cartItems").innerHTML=cart.length?cart.map(x=>{const p=products.find(y=>y.id===x.id);return `<div class="cart-row"><img src="${p.img}" alt=""><div class="cart-product-copy"><b>${p.name}</b><small>سعر القطعة: ${money(p.price)}</small><small>الكمية: ${x.qty}</small><strong>إجمالي المنتج: ${money(p.price*x.qty)}</strong><button class="remove-item" data-remove="${p.id}">حذف المنتج</button></div><div class="qty"><button data-qty="${p.id}" data-delta="-1">−</button><span>${x.qty}</span><button data-qty="${p.id}" data-delta="1">+</button></div></div>`}).join(""):'<p class="empty-cart">السلة لسه فاضية. اختار المنتجات اللي محتاجها.</p>';saveCart()}
function openCart(){$("#cartDrawer").classList.add("open");$("#cartDrawer").setAttribute("aria-hidden","false");$("#overlay").classList.add("show")}
function closeCart(){$("#cartDrawer").classList.remove("open");$("#cartDrawer").setAttribute("aria-hidden","true");$("#overlay").classList.remove("show")}
function openCheckout(){if(!cart.length){alert("السلة فارغة، أضف منتجات الأول.");return}$("#checkoutModal").classList.add("show");$("#checkoutModal").setAttribute("aria-hidden","false")}
function closeCheckout(){$("#checkoutModal").classList.remove("show");$("#checkoutModal").setAttribute("aria-hidden","true")}
$("#productsGrid").addEventListener("click",e=>{const b=e.target.closest("[data-add]");if(b)addToCart(Number(b.dataset.add))});
$("#cartItems").addEventListener("click",e=>{const q=e.target.closest("[data-qty]"),r=e.target.closest("[data-remove]");if(r){cart=cart.filter(x=>x.id!==Number(r.dataset.remove));renderCart();return}if(q){const x=cart.find(p=>p.id===Number(q.dataset.qty));if(!x)return;x.qty+=Number(q.dataset.delta);if(x.qty<=0)cart=cart.filter(p=>p!==x);renderCart()}});
$("#filters").addEventListener("click",e=>{const b=e.target.closest("[data-filter]");if(!b)return;currentFilter=b.dataset.filter;document.querySelectorAll(".filter").forEach(x=>x.classList.toggle("active",x===b));renderProducts()});
$("#searchInput").addEventListener("input",renderProducts);$("#sortProducts").addEventListener("change",renderProducts);$("#priceFilter").addEventListener("change",renderProducts);
$("#cartBtn").onclick=openCart;$("#closeCart").onclick=closeCart;$("#overlay").onclick=closeCart;$("#checkoutBtn").onclick=()=>{closeCart();openCheckout()};$("#closeCheckout").onclick=closeCheckout;$("#checkoutModal").addEventListener("click",e=>{if(e.target.id==="checkoutModal")closeCheckout()});
$("#clearCartBtn").onclick=()=>{if(cart.length&&confirm("تأكيد إفراغ السلة؟")){cart=[];renderCart()}};
$("#checkoutForm").addEventListener("submit",async e=>{
 e.preventDefault();
 if(!cart.length){alert("السلة فارغة، أضف منتجات الأول.");closeCheckout();return}
 const name=$("#customerName").value.trim(),phone=$("#customerPhone").value.trim(),address=$("#customerAddress").value.trim(),notes=$("#orderNotes").value.trim(),normalized=phone.replace(/[\s()+-]/g,"").replace(/^\+?20/,"").replace(/^0/,"");
 if(name.length<2){alert("اكتب الاسم بالكامل بشكل صحيح.");$("#customerName").focus();return}
 if(!/^1[0125][0-9]{8}$/.test(normalized)){alert("من فضلك أدخل رقم موبايل مصري صحيح.");$("#customerPhone").focus();return}
 if(address.length<5){alert("اكتب عنوان التوصيل بالتفصيل.");$("#customerAddress").focus();return}
 const btn=$("#checkoutForm").querySelector('button[type="submit"]'),original=btn.textContent;btn.disabled=true;btn.textContent="جاري تسجيل الطلب على الموقع...";
 try{
  const r=await fetch("/api/orders",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({name,phone,address,notes,items:cart.map(x=>({id:x.id,qty:x.qty}))})});
  let d={};try{d=await r.json()}catch{}
  if(!r.ok)throw new Error(d.error||"تعذر تسجيل الطلب. راجع البيانات وحاول مرة أخرى.");
  const o=d.order||{},code=o.order_code||o.code||o.id,lines=(o.items||[]).map(x=>`• ${x.name} × ${x.qty} = ${(Number(x.price)*Number(x.qty)).toLocaleString("en-US")} ج.م`).join("\n");
  const msg=`طلب جديد من AL_TOOP - STORY
رقم الطلب: ${code}
الاسم: ${name}
الموبايل: ${phone}
العنوان: ${address}

المنتجات:
${lines}

إجمالي المنتجات: ${Number(o.total||0).toLocaleString("en-US")} ج.م
الدفع: نقداً عند الاستلام
ملاحظات: ${notes||"لا يوجد"}

تم تسجيل الطلب على الموقع الإلكتروني.`;
  $("#successOrderCode").textContent=code;
  $("#successOrderDetails").textContent=(o.items||[]).map(x=>x.name+" × "+x.qty).join("، ")+" — الإجمالي: "+money(o.total);
  $("#successWhatsApp").href="https://wa.me/201107862672?text="+encodeURIComponent(msg);
  cart=[];saveCart();renderCart();$("#checkoutForm").reset();closeCheckout();
  $("#orderSuccessModal").classList.add("show");$("#orderSuccessModal").setAttribute("aria-hidden","false");
 }catch(err){alert(err.message||"حدث خطأ أثناء تسجيل الطلب.")}
 finally{btn.disabled=false;btn.textContent=original}
});
$("#successClose").onclick=()=>{$("#orderSuccessModal").classList.remove("show");$("#orderSuccessModal").setAttribute("aria-hidden","true")};
$("#orderSuccessModal").addEventListener("click",e=>{if(e.target.id==="orderSuccessModal")$("#successClose").click()});
$("#themeBtn").onclick=()=>{document.body.classList.toggle("dark");localStorage.setItem("alToopTheme",document.body.classList.contains("dark")?"dark":"light")};if(localStorage.getItem("alToopTheme")==="dark")document.body.classList.add("dark");
$("#menuBtn").onclick=()=>$(".desktop-nav").classList.toggle("show");document.querySelectorAll(".desktop-nav a").forEach(a=>a.addEventListener("click",()=>$(".desktop-nav").classList.remove("show")));
$("#year").textContent=new Date().getFullYear();$("#whatsappLink").href="https://wa.me/201107862672";renderProducts();renderCart();loadProducts();setInterval(loadProducts,60000);
