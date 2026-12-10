!function(){
var inline=document.querySelector('.toc-inline'),h1=document.querySelector('article h1');
if(inline&&h1){var nx=h1.nextElementSibling;(nx&&nx.classList.contains('page-badges')?nx:h1).after(inline);if((nx=inline.nextElementSibling)&&nx.className=='badge-help')nx.after(inline);inline.addEventListener('click',function(e){if(e.target.closest('a'))inline.open=false;});}
var links=[].slice.call(document.querySelectorAll('aside.toc a'));
if(!links.length||!('IntersectionObserver' in window))return;
var io=new IntersectionObserver(function(entries){
entries.forEach(function(entry){
if(!entry.isIntersecting)return;
links.forEach(function(a){a.classList.toggle('active',a.getAttribute('href').slice(1)===entry.target.id);});
});
},{rootMargin:'-110px 0px -70% 0px'});
links.forEach(function(a){var t=document.getElementById(decodeURIComponent(a.getAttribute('href').slice(1)));if(t)io.observe(t);});
}();
