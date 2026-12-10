!function(){
var side=document.getElementById('sidebar'),key='omega-docs-nav',seen={};
if(!side)return;
try{seen=JSON.parse(localStorage.getItem(key))||{};}catch(e){}
[].forEach.call(side.querySelectorAll('details.subgroup'),function(g){
var n=[];
for(var p=g;p&&p!==side;p=p.parentNode)if(p.tagName==='DETAILS'||p.className==='group')n.unshift(p.firstElementChild.textContent);
n=n.join('/');
if(n in seen&&!g.querySelector('.current'))g.open=seen[n];
g.addEventListener('toggle',function(){seen[n]=g.open;try{localStorage.setItem(key,JSON.stringify(seen));}catch(e){}});
});
var c=side.querySelector('a.current');
if(c){var r=side.getBoundingClientRect(),q=c.getBoundingClientRect();if(q.top<r.top||q.bottom>r.bottom-24)side.scrollTop+=q.top-r.top-r.height/3;}
}();
