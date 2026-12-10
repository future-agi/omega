!function(){
var m=document.querySelector('.page-actions');
if(!m)return;
var web=/^https?:$/.test(location.protocol),url=location.href.split('#')[0],md=m.querySelector('[data-copy="md"]'),text=null;
if(md&&web)md.hidden=false;
function load(){
return text||(text=fetch(md.getAttribute('data-src')).then(function(r){if(!r.ok)throw r;return r.text();}).catch(function(e){text=null;throw e;}));
}
m.addEventListener('toggle',function(){if(m.open&&md&&web)load().catch(function(){});});
m.addEventListener('click',function(e){
var b=e.target.closest('[data-copy]');
if(!b)return;
var t=b.querySelector('.pa-t'),was=t.textContent;
function done(s){t.textContent=s;setTimeout(function(){t.textContent=was;m.open=false;},1200);}
(b===md?load():Promise.resolve(url)).then(function(s){return navigator.clipboard.writeText(s);}).then(function(){done('Copied');},function(){done('Could not copy');});
});
document.addEventListener('click',function(e){if(m.open&&!m.contains(e.target))m.open=false;});
m.addEventListener('keydown',function(e){if(e.key==='Escape'&&m.open){m.open=false;m.querySelector('summary').focus();}});
}();
