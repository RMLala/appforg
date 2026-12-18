const fs=require('node:fs');
const path=require('node:path');
const esbuild=require(path.join(__dirname,'..','.tools','esbuild','node_modules','esbuild'));
const root=path.resolve(__dirname,'..');
const source=path.join(root,'AppForge_Studio_V15_7_Questionnaire_Client.html');
const businessSource=path.join(root,'modules/business-manager/index.html');
if(!fs.existsSync(businessSource))throw new Error('Business Manager source is required for AppForge Studio Ultimate.');

// The Android API29 emulator uses WebView 74. Keep the delivered HTML compatible
// with that engine instead of relying on users to update Android System WebView.
const webViewCompatibilityTag=`<script id="appforge-webview-compatibility">
(function(w){'use strict';
 var A=w.Array,S=w.String,O=w.Object,P=w.Promise,E=w.Element;
 if(!A.prototype.at)Object.defineProperty(A.prototype,'at',{configurable:true,writable:true,value:function(n){var i=Number(n)||0;if(i<0)i=this.length+i;return i<0||i>=this.length?void 0:this[i];}});
 if(!A.prototype.flatMap)Object.defineProperty(A.prototype,'flatMap',{configurable:true,writable:true,value:function(fn,ctx){return A.prototype.concat.apply([],this.map(fn,ctx));}});
 if(!O.fromEntries)O.fromEntries=function(items){var out={};A.from(items).forEach(function(pair){out[pair[0]]=pair[1];});return out;};
 if(!S.prototype.replaceAll)Object.defineProperty(S.prototype,'replaceAll',{configurable:true,writable:true,value:function(search,replacement){if(search instanceof RegExp){if(!search.global)throw new TypeError('replaceAll requires a global RegExp');return this.replace(search,replacement);}return this.split(S(search)).join(replacement);}});
 if(E&&!E.prototype.replaceChildren)E.prototype.replaceChildren=function(){while(this.firstChild)this.removeChild(this.firstChild);for(var i=0;i<arguments.length;i++){var child=arguments[i];if(typeof child==='string')child=w.document.createTextNode(child);if(child)this.appendChild(child);}};
 if(!w.structuredClone)w.structuredClone=function(value){if(value===void 0)return void 0;return JSON.parse(JSON.stringify(value));};
 if(P&&!P.allSettled)P.allSettled=function(items){return P.all(A.from(items).map(function(item){return P.resolve(item).then(function(value){return {status:'fulfilled',value:value};},function(reason){return {status:'rejected',reason:reason};});}));};
 if(w.crypto&&!w.crypto.randomUUID)w.crypto.randomUUID=function(){var b=new Uint8Array(16);if(w.crypto.getRandomValues)w.crypto.getRandomValues(b);else for(var i=0;i<16;i++)b[i]=Math.floor(Math.random()*256);b[6]=(b[6]&15)|64;b[8]=(b[8]&63)|128;var h=[];for(var j=0;j<16;j++)h.push((b[j]+256).toString(16).slice(1));return h.slice(0,4).join('')+'-'+h.slice(4,6).join('')+'-'+h.slice(6,8).join('')+'-'+h.slice(8,10).join('')+'-'+h.slice(10,16).join('');};
})(window);
</script>`;
const capacitorTag='<script src="capacitor.js"></script><script>if(window.Capacitor?.registerPlugin)document.documentElement.style.visibility="hidden"</script>';
function transpileInlineScripts(html,label){
 let cursor=0,index=0,count=0,output='';
 const lower=html.toLowerCase();
 const openTag=/<script\b/ig;
 while(true){
  openTag.lastIndex=cursor;
  const match=openTag.exec(html);
  if(!match)break;
  const open=match.index,tagEnd=html.indexOf('>',open);
  if(tagEnd<0)throw new Error(label+' has an unterminated script opening tag.');
  const close=lower.indexOf('</script',tagEnd+1);
  if(close<0)throw new Error(label+' has an unclosed script block.');
  const closeEnd=html.indexOf('>',close);
  if(closeEnd<0)throw new Error(label+' has an invalid script closing tag.');
  const attributes=html.slice(open+7,tagEnd);
  const code=html.slice(tagEnd+1,close);
  index++;
  let block=html.slice(open,closeEnd+1);
  if(!/\bsrc\s*=/i.test(attributes)&&code.trim()){
   const typeMatch=attributes.match(/\btype\s*=\s*["']([^"']+)["']/i);
   const type=typeMatch?typeMatch[1].toLowerCase():'text/javascript';
   if(type==='text/javascript'||type==='application/javascript'||type==='text/ecmascript'||type==='application/ecmascript'||type==='module'){
    try{
     const transformed=esbuild.transformSync(code,{loader:'js',target:'chrome74',charset:'utf8',legalComments:'none',sourcefile:label+'-inline-'+index+'.js'});
     block='<script'+attributes+'>'+transformed.code+'</script>';
     count++;
    }catch(error){throw new Error(label+' inline script #'+index+' is not valid/transpilable for WebView 74: '+error.message);}
   }
  }
  output+=html.slice(cursor,open)+block;
  cursor=closeEnd+1;
 }
 output+=html.slice(cursor);
 if(count===0)throw new Error(label+' contains no inline scripts to transpile; refusing to ship an unverified WebView bundle.');
 console.log(label+': '+count+' inline scripts transpiled for Chrome/WebView 74.');
 return output;
}
function transpileEmbeddedQuestionnaire(html){
 const marker='const CRM_QUESTIONNAIRE_TEMPLATE = "';
 const endMarker='";\nconst crmQEsc';
 let cursor=0,count=0;
 while(true){
  const markerAt=html.indexOf(marker,cursor);
  if(markerAt<0)break;
  const valueStart=markerAt+marker.length;
  const valueEnd=html.indexOf(endMarker,valueStart);
  if(valueEnd<0)throw new Error('CRM questionnaire HTML template string is not properly terminated.');
  const literal=html.slice(valueStart,valueEnd);
  let questionnaire;
  try{questionnaire=JSON.parse('"'+literal+'"');}
  catch(error){throw new Error('CRM questionnaire HTML template string is invalid: '+error.message);}
  questionnaire=questionnaire.replace('</head>',webViewCompatibilityTag+'</head>');
  questionnaire=transpileInlineScripts(questionnaire,'CRM questionnaire');
  const encoded=JSON.stringify(questionnaire).slice(1,-1).replace(/</g,'\\u003c').replace(/>/g,'\\u003e').replace(/&/g,'\\u0026');
  html=html.slice(0,valueStart)+encoded+html.slice(valueEnd);
  cursor=valueStart+encoded.length+endMarker.length;
  count++;
 }
 console.log('CRM questionnaire templates prepared for WebView 74: '+count+'.');
 return html;
}
let studioHtml=fs.readFileSync(source,'utf8').replace('</head>',webViewCompatibilityTag+capacitorTag+'</head>');
studioHtml=transpileEmbeddedQuestionnaire(studioHtml);
const titleStart=studioHtml.indexOf('<title>');const titleEnd=studioHtml.indexOf('</title>',titleStart);if(titleStart<0||titleEnd<0)throw new Error('Studio title missing');studioHtml=studioHtml.slice(0,titleStart)+'<title>AppForge Studio Ultimate — 15.8.11</title>'+studioHtml.slice(titleEnd+8);
studioHtml=studioHtml.replace('<h1>AppForge <span style="color:var(--b)">V15.8</span></h1>','<h1>AppForge <span style="color:var(--b)">Studio Ultimate</span></h1>');
let prompti=fs.readFileSync(path.join(root,'PromptiPro.html'),'utf8').replace('</head>',webViewCompatibilityTag+capacitorTag+'</head>');
let businessHtml=fs.readFileSync(businessSource,'utf8').replace('</head>',webViewCompatibilityTag+'</head>');
if(!businessHtml.toLowerCase().includes('<html')||!businessHtml.toLowerCase().includes('</html>'))throw new Error('Invalid Business Manager HTML source');
const businessMenuAnchor='<div class="bm-more-menu hidden" id="bmMoreMenu" role="menu">';
if(!businessHtml.includes(businessMenuAnchor))throw new Error('Business Manager navigation anchor missing');
const studioReturn='<a id="ultimate-studio-home" href="#" role="menuitem" style="display:block;padding:11px 12px;color:inherit;text-decoration:none;font-size:13px" onclick="event.preventDefault();window.parent.postMessage({type:\'appforge-ultimate-studio-home\'},\'*\')">✦ AppForge Studio Ultimate</a>';
const bundledBusinessHtml=transpileInlineScripts(businessHtml.replace(businessMenuAnchor,businessMenuAnchor+studioReturn),'Business Manager');
const safeBusinessHtml=JSON.stringify(bundledBusinessHtml).replace(/</g,'\\\\u003c').replace(/>/g,'\\\\u003e').replace(/&/g,'\\\\u0026');
const navAnchor='<aside class="nav" id="mainNav" aria-label="Menu principal">';
if(!studioHtml.includes(navAnchor))throw new Error('Studio navigation anchor missing: refusing incomplete integration');
const launchMarkup='<div class="nav-label" id="ultimate-business-label">APPFORGE STUDIO ULTIMATE</div><button type="button" class="ultimate-business-launcher" id="ultimate-business-launcher" aria-controls="ultimate-business-frame" aria-label="Ouvrir le module Business Manager">▣ &nbsp; Business Manager</button>';
studioHtml=studioHtml.replace(navAnchor,navAnchor+launchMarkup);
const integrationStart='<style id="ultimate-business-style">#ultimate-business-frame{display:none;position:fixed;inset:0;width:100vw;height:100vh;height:100dvh;border:0;z-index:10000;background:#0b1020}#ultimate-business-frame.is-active{display:block}body.ultimate-business-open .shell{display:none!important}</style><iframe id="ultimate-business-frame" title="Business Manager intégré à AppForge Studio Ultimate" aria-label="Business Manager intégré" referrerpolicy="no-referrer"></iframe><script id="ultimate-business-runtime">(()=>{const shell=document.querySelector(".shell");const frame=document.getElementById("ultimate-business-frame");const launcher=document.getElementById("ultimate-business-launcher");if(!shell||!frame||!launcher)throw new Error("Ultimate Business Manager integration is incomplete");const businessDocument=';
const integrationEnd=';let opened=false;function closeBusiness(updateHistory){if(!opened)return;opened=false;frame.classList.remove("is-active");document.body.classList.remove("ultimate-business-open");document.title="AppForge Studio Ultimate — 15.8.11";if(updateHistory&&history.state&&history.state.appforgeBusinessManager){try{history.back()}catch(_){}}}function openBusiness(){if(opened)return;if(!frame.hasAttribute("srcdoc"))frame.srcdoc=businessDocument;opened=true;frame.classList.add("is-active");document.body.classList.add("ultimate-business-open");document.title="Business Manager — AppForge Studio Ultimate";try{history.pushState({appforgeBusinessManager:true},"","#business-manager")}catch(_){}}launcher.addEventListener("click",openBusiness);window.addEventListener("message",event=>{if(event.source===frame.contentWindow&&event.data&&event.data.type==="appforge-ultimate-studio-home")closeBusiness(true)});window.addEventListener("popstate",()=>closeBusiness(false));})();</script>';
const integrationMarkup=integrationStart+safeBusinessHtml+integrationEnd;
if(!studioHtml.includes('</body>'))throw new Error('Studio body closing tag missing');
studioHtml=studioHtml.replace('</body>',integrationMarkup+'</body>');
studioHtml=transpileInlineScripts(studioHtml,'Studio');
prompti=transpileInlineScripts(prompti,'PromptiPro');
const dist=path.join(root,'dist');
fs.mkdirSync(dist,{recursive:true});
fs.writeFileSync(path.join(dist,'index.html'),studioHtml);
fs.writeFileSync(path.join(dist,'PromptiPro.html'),prompti);
function transpileJsFile(input,output,label){
 const code=fs.readFileSync(input,'utf8');
 const transformed=esbuild.transformSync(code,{loader:'js',target:'chrome74',charset:'utf8',legalComments:'none',sourcefile:label+'.js'});
 fs.mkdirSync(path.dirname(output),{recursive:true});
 fs.writeFileSync(output,transformed.code);
 console.log(label+': external JavaScript transpiled for Chrome/WebView 74.');
}
transpileJsFile(path.join(root,'node_modules/@capacitor/core/dist/capacitor.js'),path.join(dist,'capacitor.js'),'Capacitor bridge');
const sdk=path.join(root,'cloud/license-worker/client/appforge-cloud-sync.js');
const sdkOut=path.join(dist,'cloud/license-worker/client/appforge-cloud-sync.js');
transpileJsFile(sdk,sdkOut,'AppForge Cloud SDK');
fs.copyFileSync(path.join(root,'cloud/license-worker/README.md'),path.join(dist,'cloud/license-worker/README.md'));
// Keep the original same-origin module route inside the Android/web bundle for storage continuity and rollback.
const businessDest=path.join(dist,'modules/business-manager/index.html');
fs.mkdirSync(path.dirname(businessDest),{recursive:true});
fs.writeFileSync(businessDest,bundledBusinessHtml);
console.log('AppForge Studio Ultimate 15.8.11 : application générée avec compatibilité Android WebView 74.');
