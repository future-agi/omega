!function(){var d=document,A=d.querySelector('article'),C=navigator.clipboard,U=location.href.split('#')[0],W=navigator.modelContext||d.modelContext
if(W&&W.registerTool)d.head.appendChild(d.createElement('script')).src=(window.OMEGA_ROOT||'')+'webmcp.js'
if(!A||!C)return
function k(p,w,f){var b=p.appendChild(d.createElement('button'));b.className='ask';b.textContent='Ask';b.setAttribute('aria-label','Ask about this '+w)
b.onclick=function(){C.writeText('Help me with this '+w+' of the Omega docs, '+f()+'\n\nMore: node scripts/docs/mcp/server.mjs').then(function(){b.textContent='Copied';setTimeout(function(){b.textContent='Ask'},1500)})}}
A.querySelectorAll('h2[id]').forEach(function(h){var t=U+'#'+h.id+'\n\n## '+h.textContent.slice(1);k(h,'section',function(){
for(var s=t,n=h.nextElementSibling;n&&!/^H[12]$/.test(n.tagName);n=n.nextElementSibling)s+='\n\n'+n.innerText.replace(/^(Ask|Copy|Copied)\n/gm,'');return s})})
A.querySelectorAll('.code-head').forEach(function(h){var s=h.querySelector('.code-source a'),e=h.querySelector('.code-tested'),
t=U+(s?'\nFile: '+s.href:'')+(e?'\nTested: '+e.title:'')+'\n\n';k(h,'code',function(){return t+h.parentNode.querySelector('code').textContent})})}()
