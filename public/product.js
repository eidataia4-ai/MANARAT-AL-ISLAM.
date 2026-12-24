const $=s=>document.querySelector(s);
const money=n=>Number(n||0).toLocaleString("en-US")+" ج.م";
function egyptWhatsApp(value){let digits=String(value||"").replace(/\D/g,"");if(digits.startsWith("00"))digits=digits.slice(2);if(digits.startsWith("20"))return digits;if(digits.startsWith("0"))digits=digits.slice(1);return digits?"20"+digits:""}
const safeImage=v=>{const x=String(v||"");return x.startsWith("https://")||/^data:image\/(png|jpeg|webp);base64,/i.test(x)?x:""};
const esc=v=>String(v??"").replace(/[&<>"]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c])).replaceAll("'","&#39;");
async function init(){
 try{
  const id=location.pathname.split("/").filter(Boolean).pop();
  const r=await fetch("/api/products",{cache:"no-store"}),d=await r.json();
  if(!r.ok)throw Error(d.error||"تعذر تحميل المنتج");
  const p=(d.products||[]).find(x=>String(x.id)===String(id));
  if(!p)throw Error("المنتج غير موجود أو لم يعد متاحاً.");
  const imgs=(Array.isArray(p.images)&&p.images.length?p.images:[p.img]).slice(0,5).map(safeImage).filter(Boolean);
  if(!imgs.length)throw Error("صور المنتج غير متاحة حالياً.");
  $("#mainProductImage").src=imgs[0];$("#mainProductImage").alt=p.name||"صورة المنتج";
  $("#productThumbs").innerHTML=imgs.map((src,i)=>'<button type="button" class="'+(i===0?"active":"")+'" data-image="'+i+'" aria-label="عرض الصورة '+(i+1)+'"><img src="'+esc(src)+'" alt="صورة '+(i+1)+'"></button>').join("");
  $("#productName").textContent=p.name||"";$("#productCategory").textContent=p.category||"";
  $("#productDescription").textContent=p.desc||"لا يوجد وصف إضافي لهذا المنتج.";$("#productPrice").textContent=money(p.price);
  $("#productDetail").hidden=false;$("#productState").hidden=true;
  $("#productThumbs").addEventListener("click",e=>{const b=e.target.closest("[data-image]");if(!b)return;$("#mainProductImage").src=imgs[Number(b.dataset.image)];$("#productThumbs").querySelectorAll("button").forEach(x=>x.classList.toggle("active",x===b));});
  $("#addProductToCart").onclick=()=>{let cart=[];try{cart=JSON.parse(localStorage.getItem("manaratCart")||"[]");if(!Array.isArray(cart))cart=[]}catch{}const pid=Number(p.id),line=cart.find(x=>Number(x.id)===pid);if(line)line.qty=Number(line.qty||0)+1;else cart.push({id:pid,qty:1});localStorage.setItem("manaratCart",JSON.stringify(cart));$("#addProductToCart").textContent="تمت الإضافة إلى السلة ✓";$("#addProductToCart").disabled=true;setTimeout(()=>location.href="/#products",700);};
  try{const c=await fetch("/api/store-config",{cache:"no-store"}).then(x=>x.json());const wa=egyptWhatsApp(c.whatsapp);if(wa){$("#whatsappLink").href="https://wa.me/"+wa;$("#whatsappLink").hidden=false}}catch{}
 }catch(e){$("#productState").textContent=e.message||"تعذر تحميل المنتج.";}
}
init();