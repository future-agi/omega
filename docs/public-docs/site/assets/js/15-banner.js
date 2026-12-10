!function(){
var x=document.querySelector('.banner-close');
if(x)x.addEventListener('click',function(){
document.documentElement.classList.add('banner-off');
try{localStorage.setItem('omega-docs-banner',x.getAttribute('data-banner'));}catch(e){}
var b=document.querySelector('.brand');if(b)b.focus();
});
}();
