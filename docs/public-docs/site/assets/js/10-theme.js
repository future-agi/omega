!function(){
var d=document.documentElement,b=document.getElementById('theme-toggle');
if(!b)return;
function label(){var t='Colour theme: '+(d.getAttribute('data-theme')||'system');b.setAttribute('aria-label',t);b.title=t;}
label();
b.addEventListener('click',function(){
var o=matchMedia('(prefers-color-scheme: dark)').matches?['system','light','dark']:['system','dark','light'];
var m=o[(o.indexOf(d.getAttribute('data-theme')||'system')+1)%3];
if(m==='system')d.removeAttribute('data-theme');else d.setAttribute('data-theme',m);
try{if(m==='system')localStorage.removeItem('omega-docs-theme');else localStorage.setItem('omega-docs-theme',m);}catch(e){}
label();
});
}();
