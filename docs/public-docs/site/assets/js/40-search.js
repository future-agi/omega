var srWant=null, srLoading=false, srKey=document.querySelector('[data-omega-search] kbd');if(srKey&&/Mac|iP(hone|ad|od)/.test(navigator.platform||''))srKey.textContent='⌘K';function srOpen(q){var from=document.activeElement;if(window.OmegaSearch&&OmegaSearch.open){OmegaSearch.open(q,from);return;}
srWant=[q,from];if(srLoading)return;srLoading=true;var s=document.createElement('script');s.src=(window.OMEGA_ROOT||'')+'search/engine.js';s.onload=function(){var w=srWant;srWant=null;OmegaSearch.open(w[0],w[1]);};s.onerror=function(){srLoading=false;srWant=null;};document.head.appendChild(s);}
document.addEventListener('keydown',function(e){var t=e.target||{}, typing=/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)||t.isContentEditable;if((e.metaKey||e.ctrlKey)&&!e.altKey&&(e.key==='k'||e.key==='K')){e.preventDefault();srOpen('');}
else if(e.key==='/'&&!typing&&!e.metaKey&&!e.ctrlKey&&!e.altKey){e.preventDefault();srOpen('');}
else if(srWant&&!typing&&e.key.length===1&&!e.metaKey&&!e.ctrlKey){e.preventDefault();srWant[0]+=e.key;}
});document.addEventListener('click',function(e){var t=e.target&&e.target.closest&&e.target.closest('[data-omega-search]');if(t){e.preventDefault();srOpen('');}
});var srQ=/[?&]q=([^&#]*)/.exec(location.search);if(srQ){try{srOpen(decodeURIComponent(srQ[1].replace(/\+/g,' ')));}catch(e){}}
