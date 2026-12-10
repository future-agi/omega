document.querySelectorAll('.code-block .copy').forEach(function(b){
var t,n=0,s=b.parentNode.querySelector('.copy-status');
function reset(){b.textContent='Copy';s.textContent='';s.className='copy-status sr-only';}
b.addEventListener('click',async function(){
var c=b.parentNode.querySelector('pre code'),i=++n,m='Copied';
if(!c)return;
clearTimeout(t);reset();
try{await navigator.clipboard.writeText(c.textContent);}
catch(e){
if(i!==n)return;
var r=document.createRange(),v=getSelection();
c.parentNode.focus({preventScroll:true});
r.selectNodeContents(c);v.removeAllRanges();v.addRange(r);
m='Press Ctrl/Cmd+C to copy';
}
if(i!==n)return;
b.textContent=m==='Copied'?m:'Copy';s.textContent=m;
s.className='copy-status'+(m==='Copied'?' sr-only':'');
t=setTimeout(reset,4000);
});
});
