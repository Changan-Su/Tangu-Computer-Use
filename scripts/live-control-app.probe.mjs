// Runs Live control on a real app with a scripted stand-in for the model and prints when each turn got its picture.
//   SCRIPT='scroll 400 500 400|scroll 400 500 -400|done' node scripts/live-control-app.probe.mjs "<app name>"
// Uses the helper named by PI_COMPUTER_USE_HELPER_APP_PATH and PI_CU_SOCKET_PATH. It sends real input: script only harmless steps.
import { build } from 'esbuild'; import path from 'node:path'; import { pathToFileURL } from 'node:url'; import { mkdtempSync } from 'node:fs'; import os from 'node:os';
const root=process.cwd(), out=path.join(mkdtempSync(path.join(os.tmpdir(),'cup-')),'p.mjs');
await build({stdin:{resolveDir:root,loader:'ts',contents:`export { buildToolProvider } from './src/tools.ts';`},bundle:true,platform:'node',format:'esm',target:'node20',outfile:out,logLevel:'silent',banner:{js:"import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);"},alias:{'@earendil-works/pi-coding-agent':path.join(root,'src/pi-compat.ts')}});
const m=await import(pathToFileURL(out).href);
const tools=m.buildToolProvider({getScopeSettings:()=>({live_steps:true,live_control:true,browser_use:false}),isPluginEnabledSync:()=>true}).tools();
const t0=Date.now(), script=(process.env.SCRIPT||'done probe').split('|'); let n=0;
const askModel=async({images,onText,...rest})=>{const say=script[Math.min(n++,script.length-1)]; console.log(Date.now()-t0,'ms turn',n,'images',images.length,'last',images.at(-1)?.length,'->',say); onText(say+'\n'); return {text:say+'\n'}};
const r=String(await tools.find(t=>t.name==='ensure_app').execute({app:process.argv[2],goal:'Look only.'},{userId:'u',appId:'a',sessionId:'s',runId:'probe'+Date.now(),execMode:'host',cwd:root,askModel,collectImage:()=>true}).catch(e=>'ERR '+e.message));
console.log(Date.now()-t0,'ms end',r.replace(/(["“]).*?(["”])/g,'<…>').split('\n').filter(l=>!/^- @r/.test(l)).slice(0,12).join('\n').slice(0,900)); process.exit()
