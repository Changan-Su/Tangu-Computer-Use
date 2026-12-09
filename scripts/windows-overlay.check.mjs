import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {fileURLToPath} from 'node:url';
import {PNG} from 'pngjs';
assert.equal(process.platform, 'win32', 'This check requires a Windows desktop');
const [helperPath, evidenceDir] = process.argv.slice(2);
const dedicated = process.env.GITHUB_ACTIONS === 'true' && process.env.CU_PARITY_DEDICATED_DESKTOP === 'true';
assert.ok(helperPath, 'Pass the Windows helper path and optionally an evidence directory');
const helper = path.resolve(helperPath);
const fixtureSource = fileURLToPath(new URL('./vision-fixture/windows-overlay.cs', import.meta.url));
const base = evidenceDir ? path.resolve(evidenceDir) : os.tmpdir();
fs.mkdirSync(base, {recursive:true});
const stage = fs.mkdtempSync(path.join(base,'cu-overlay-'));
const outputs = [];
const procs = [];
function log(name, detail, pass=true) {
  outputs.push({name, pass, detail});
  console.log(JSON.stringify(outputs.at(-1)));
}
function fixture(id, independent = false) {
  const state = path.join(stage,id + '.json'), cmd = path.join(stage,id + '.cmd');
  const quote = s => "'" + s.replaceAll("'", "''") + "'";
  const userScript = [
    '$ErrorActionPreference = "Stop"; $ProgressPreference = "SilentlyContinue"',
    'Add-Type -AssemblyName System.Windows.Forms,System.Drawing,System.Web.Extensions',
    '$refs = @([System.Windows.Forms.Form].Assembly.Location,[System.Drawing.Bitmap].Assembly.Location,[System.Web.Script.Serialization.JavaScriptSerializer].Assembly.Location)',
    'Add-Type -TypeDefinition (Get-Content -LiteralPath ' + quote(fixtureSource) + ' -Raw) -ReferencedAssemblies $refs',
    '[WindowsOverlayFixture]::Run(' + quote(state) + ',' + quote(cmd) + ',$' + independent + ')'
  ].join('\r\n');
  const process = spawn('powershell.exe',['-NoProfile','-NonInteractive','-STA','-EncodedCommand',Buffer.from(userScript,'utf16le').toString('base64')],{windowsHide:true,stdio:['ignore','ignore','pipe'],env:{...globalThis.process.env,CU_OVERLAY_HELPER_PID:String(bridge.pid)}});
  process.stderr.on('data',data => fs.appendFileSync(path.join(stage,id + '.log'),data));
  procs.push(process);
  let serial=0;
  function read() { try { return JSON.parse(fs.readFileSync(state,'utf8')); } catch { return null; } }
  async function wait(s=0) {
    for(let i=0;i<220;i++) {
      if(process.exitCode !== null) throw new Error('Fixture exited: ' + stage);
      const row=read();
      if(row?.serial >= s) return row;
      await delay(75);
    }
    throw new Error('Fixture timeout: ' + stage);
  }
  async function command(name) {
    const data=++serial + ':' + name;
    for(let attempt=0;;attempt++) {
      try { fs.writeFileSync(cmd,data); break; }
      catch(error) {
        if(!['EBUSY','EPERM'].includes(error.code) || attempt>=26) throw error;
        await delay(20);
      }
    }
    if(name !== 'exit') return wait(serial);
  }
  return {wait,command,read};
}
const bridge=spawn(helper,[],{windowsHide:true,stdio:['pipe','pipe','pipe']});
procs.push(bridge);
bridge.stderr.on('data',data => fs.appendFileSync(path.join(stage,'bridge.log'),data));
const pending=new Map();
let sequence=0;
createInterface({input:bridge.stdout}).on('line',line => {
  const reply=JSON.parse(line);
  pending.get(reply.id)?.(reply);
});
function request(cmd,args={}) {
  const id=String(++sequence);
  return new Promise((resolve,reject) => {
    const timeout=setTimeout(()=>{pending.delete(id);reject(new Error(cmd + ' timed out'));},6500);
    pending.set(id,reply=>{clearTimeout(timeout);pending.delete(id);resolve(reply);});
    bridge.stdin.write(JSON.stringify({protocolVersion:4,id,cmd,args}) + '\n');
  });
}
async function roots(pid) {
  const reply = await request('listRoots',{pid});
  assert.ok(reply.ok,JSON.stringify(reply));
  return reply.result.roots ?? reply.result.windows ?? reply.result;
}
function look(root) {return request('look',{rootRef:root.rootRef,includeImage:true,readText:'never'});}
function imageInfo(reply,hwnd,rgb) {
  if (!reply.ok || !reply.result.image?.jpegBase64) return {good:false,code:reply.error?.code,message:reply.error?.message,hwnd:reply.result?.window?.windowId};
  const png=PNG.sync.read(Buffer.from(reply.result.image.jpegBase64,'base64'));
  let match=0,opaque=0;
  for(let i=0;i<png.data.length;i+=4) {
    if(rgb.every((c,j)=>Math.abs(c-png.data[i+j])<6)) match++;
    if(png.data[i+3]===255) opaque++;
  }
  const marker=match/(png.width*png.height), opacity=opaque/(png.width*png.height);
  return {good:reply.result.window.windowId===hwnd && marker>.2 && opacity>.99,hwnd:reply.result.window.windowId,size:[png.width,png.height],marker,opacity};
}
function find(node,label) {
  if (!node) return;
  if ((node.label ?? node.name ?? node.title)===label) return node;
  for(const child of node.children ?? []) {
    const match=find(child,label);
    if(match) return match;
  }
}
let probe, healthy;
function greenPixels(reply) {
  assert.ok(reply.ok && reply.result.image,JSON.stringify(reply.error));
  const png=PNG.sync.read(Buffer.from(reply.result.image.jpegBase64,'base64'));
  let total=0;
  for(let i=0;i<png.data.length;i+=4) {
    if(png.data[i]<100 && png.data[i+1]>170 && png.data[i+2]<110 && png.data[i+3]===255) total++;
  }
  return total;
}
try {
  probe=fixture('overlay');
  const boot=await probe.wait();
  const root=(await roots(boot.pid)).find(root=>root.windowId===boot.a.hwnd);
  assert.ok(root);
  const sample=async ()=>(await probe.command('sample')).sample;
  async function untilSample(predicate,max=2300) {
    const limit=performance.now()+max;
    let current;
    do {
      current=await sample();
      if(predicate(current)) break;
      await delay(80);
    } while(performance.now()<limit);
    return current;
  }
  const original=await look(root);
  const baseline=await sample();
  log('baseline',{baseline,pngGreen:greenPixels(original),foreground:boot.fg});
  async function actFor(runId, enabled) {
    const frame=await look(root);
    const edit=find(frame.result?.outline,'ProbeEdit');
    assert.ok(edit?.ref,JSON.stringify(frame.error));
    const result=await request('act',{
      action:'setText',target:{ref:edit.ref},policy:'background',pid:boot.pid,
      lookId:frame.result.lookId,params:{text:'test-' + runId + '-' + enabled},
      cursorOverlay:enabled,runId,overlayStyle:{fill:'#00ff00',edge:'#00ff00'},reduceMotion:true,clickAfterArrival:false,
    });
    log('background act delivery',{runId,enabled,...result},result.ok && result.result?.outcome!=='didnt');
    return result;
  }
  await actFor('overlay-qa-run-1',true);
  const painted=await untilSample(s=>s.overlay && s.outside>baseline.outside+20);
  const extendedStyles = painted.style >>> 0;
  const styleMask = 0x080800a0; // NOACTIVATE, LAYERED, TOOLWINDOW, TRANSPARENT
  log('visible native border in chosen color and nonactivating layered window',painted,
    painted.overlay!==0 && painted.outside>baseline.outside+20 && (extendedStyles & styleMask)===styleMask);
  const image=await look(root);
  const marker=imageInfo(image,root.windowId,[65,105,225]);
  const excluded=greenPixels(image);
  log('target window PNG excludes native highlight',{...marker,baseline:greenPixels(original),observed:excluded},marker.good&&excluded===greenPixels(original));
  await probe.command('partial-cover');
  const obstructed=await untilSample(s=>s.z[0]>=0 && s.covered===0 && s.edgeRight>baseline.edgeRight+5);
  log('occluder remains above the overlay and blocks its pixels',obstructed,
    obstructed.overlay!==0 && obstructed.z[0]>=0 && obstructed.z[0]<obstructed.z[1] &&
    obstructed.z[1]<obstructed.z[2] && obstructed.covered===0 && obstructed.edgeRight>baseline.edgeRight+5);
  await probe.command('uncover');
  await probe.command('move');
  const moved=await untilSample(s=>s.overlay && Math.abs((s.o.Left-painted.o.Left)-(s.a.Left-painted.a.Left))<=3);
  log('border follows moved target without a second act',moved,
    moved.overlay!==0 && moved.a.Left-painted.a.Left>400 &&
    Math.abs((moved.o.Left-painted.o.Left)-(moved.a.Left-painted.a.Left))<=3 &&
    Math.abs((moved.o.Top-painted.o.Top)-(moved.a.Top-painted.a.Top))<=3);
  await request('overlayTurn',{phase:'end',runId:'unrelated-run'});
  const retained=await sample();
  log('unrelated run does not clear overlay',retained,retained.overlay!==0);
  const done=await request('overlayTurn',{phase:'end',runId:'overlay-qa-run-1'});
  const cleared=await untilSample(s=>s.overlay===0);
  log('matching run removes overlay',{done,cleared},done.ok&&cleared.overlay===0);
  await actFor('overlay-qa-run-2',true);
  const enabled=await untilSample(s=>s.overlay!==0);
  await actFor('overlay-qa-run-2',false);
  const disabled=await untilSample(s=>s.overlay===0);
  log('disabling removes visible overlay',{before:enabled.overlay,after:disabled.overlay},enabled.overlay!==0&&disabled.overlay===0);
  await actFor('overlay-qa-run-3',true);
  const aboutToMinimize=await untilSample(s=>s.overlay!==0);
  await probe.command('minimize');
  const minimized=await untilSample(s=>s.overlay===0);
  log('minimizing leaves no native overlay',{before:aboutToMinimize.overlay,after:minimized.overlay},aboutToMinimize.overlay!==0&&minimized.overlay===0);
  const minimizedImage=await look(root);
  const minimizedOutline=await request('look',{
    rootRef:root.rootRef,includeImage:false,readText:'never',
  });
  const editAvailable=Boolean(find(minimizedOutline.result?.outline,'ProbeEdit')?.ref);
  log('minimized image reports failure and the accessibility outline remains available',
    {error:minimizedImage.error,editAvailable},
    !minimizedImage.ok && minimizedImage.error?.code==='capture_failed' && minimizedOutline.ok && editAvailable);
  const minimizedState=await probe.wait();
  assert.equal(minimizedState.foreground,boot.fg,'Minimizing a background fixture must leave the original foreground intact');
  const restoredState=await probe.command('restore');
  assert.equal(restoredState.a.minimized,false);
  const restored=imageInfo(await look(root),root.windowId,[65,105,225]);
  log('restoring the window returns its own image',restored,restored.good);
  const end=await probe.wait();
  log('foreground remains with the original window and input reaches fixture',{before:boot.fg,after:end.foreground,input:end.a.input},end.foreground===boot.fg && end.a.input==='test-overlay-qa-run-3-true');
  healthy=fixture('healthy',true);
  const second=await healthy.wait();
  const otherRoot=(await roots(second.pid)).find(candidate=>candidate.windowId===second.a.hwnd);
  assert.ok(otherRoot && otherRoot.title===root.title && otherRoot.pid!==root.pid);
  assert.ok(imageInfo(await look(otherRoot),otherRoot.windowId,[255,165,0]).good);
  if (dedicated) {
    const exactArgs={rootRef:root.rootRef,pid:root.pid,windowId:root.windowId};
    const wrongPid=await request('focusWindow',{...exactArgs,pid:otherRoot.pid});
    const wrongWindow=await request('focusWindow',{...exactArgs,windowId:otherRoot.windowId});
    const untouched=await probe.wait();
    log('focusWindow refuses the wrong process or window before changing foreground',
      {wrongPid:wrongPid.error,wrongWindow:wrongWindow.error,foreground:untouched.foreground},
      !wrongPid.ok&&wrongPid.error?.code==='stale_ref'&&!wrongWindow.ok&&wrongWindow.error?.code==='stale_ref'&&untouched.foreground===boot.fg&&!untouched.a.minimized);
    async function waitForFocus(fixture, hwnd, check) {
      const deadline=performance.now()+2800;
      let state;
      do {
        state=await fixture.wait();
        if(state.foreground===hwnd&&check(state)) return state;
        await delay(75);
      } while(performance.now()<deadline);
      throw new Error('Focus did not reach owned fixture HWND '+hwnd+': '+JSON.stringify(state));
    }
    async function grantFromOther() {
      await healthy.command('grant-helper-focus');
      await waitForFocus(healthy,otherRoot.windowId,state=>state.granted===true);
    }
    await grantFromOther();
    const granted=await request('focusWindow',exactArgs);
    const foregrounded=await waitForFocus(probe,root.windowId,state=>!state.a.minimized);
    log('focusWindow reports actual foreground after the explicit focus grant',
      {reply:granted.result??granted.error,foreground:foregrounded.foreground},
      granted.ok&&granted.result?.focused===true&&foregrounded.foreground===root.windowId);
    const minimizedBeforeFocus=await probe.command('minimize');
    assert.equal(minimizedBeforeFocus.a.minimized,true);
    await grantFromOther();
    const restoredFocus=await request('focusWindow',exactArgs);
    const firstState=await waitForFocus(probe,root.windowId,state=>!state.a.minimized);
    log('focusWindow explicitly restores the minimized target and verifies its foreground',
      {reply:restoredFocus.result??restoredFocus.error,foreground:firstState.foreground,wasMinimized:minimizedBeforeFocus.a.minimized},
      restoredFocus.ok&&restoredFocus.result?.focused===true&&firstState.foreground===root.windowId);
    const justExited=spawn(globalThis.process.execPath,['-e','process.exit(0)'],{windowsHide:true,stdio:'ignore'});
    const exitedPid=justExited.pid;
    assert.ok(exitedPid);
    assert.equal((await once(justExited,'exit'))[0],0);
    const leaseRun='overlay-qa-launch-foreground';
    const matching=await request('reportLaunchForeground',{pid:boot.pid,runId:leaseRun});
    const background=await request('reportLaunchForeground',{pid:otherRoot.pid,runId:leaseRun});
    const dead=await request('reportLaunchForeground',{pid:exitedPid,runId:leaseRun});
    const afterLease=await probe.wait();
    log('a launch lease is issued only for the exact live foreground process',
      {matching:matching.result??matching.error,background:background.result??background.error,exited:dead.result??dead.error,
        foreground:afterLease.foreground},
      matching.ok&&matching.result?.active===true && background.ok&&background.result?.active===false &&
      dead.ok&&dead.result?.active===false && afterLease.foreground===root.windowId);
    const frame=await look(root);
    assert.ok(frame.ok, JSON.stringify(frame.error));
    const bounds=frame.result.window.framePoints;
    const image=frame.result.image;
    const clickAt={
      x:Math.round((firstState.a.click.x-bounds.x)*image.width/bounds.w),
      y:Math.round((firstState.a.click.y-bounds.y)*image.height/bounds.h),
    };
    const click=()=>request('act',{
      action:'click',target:clickAt,policy:'foreground',pid:boot.pid,
      lookId:frame.result.lookId,params:{button:'left'},cursorOverlay:true,
      runId:'overlay-qa-physical-clicks',overlayStyle:{fill:'#00ff00',edge:'#00ff00'},
      reduceMotion:true,clickAfterArrival:false,
    });
    assert.equal(firstState.a.click.hit,firstState.a.click.control);
    const one=await click();
    const withPointer=await untilSample(s=>s.overlay!==0 && s.pointerPixels>20);
    const beforeSecond=await probe.wait();
    assert.equal(beforeSecond.foreground,root.windowId, 'The first click must leave the fixture in front');
    assert.equal(beforeSecond.a.click.hit,beforeSecond.a.click.control,'WindowFromPoint must identify the real button while the overlay is visible');
    const two=await click();
    await delay(150);
    const secondState=await probe.wait();
    log('two physical clicks reach the same button through the native pointer marker',
      {one:one.result??one.error,two:two.result??two.error,overlay:withPointer.overlay,pointerPixels:withPointer.pointerPixels,before:firstState.a.Clicks,first:beforeSecond.a.Clicks,second:secondState.a.Clicks},
      one.ok && two.ok && one.result.performed?.delivery==='hid' && two.result.performed?.delivery==='hid' &&
      withPointer.overlay!==0 && withPointer.pointerPixels>20 && beforeSecond.a.Clicks===firstState.a.Clicks+1 &&
      secondState.a.Clicks===firstState.a.Clicks+2 && secondState.foreground===root.windowId);
    await request('overlayTurn',{phase:'end',runId:'overlay-qa-physical-clicks'});
  } else {
    console.log('Physical foreground clicks require the dedicated Windows Actions runner.');
  }
  await probe.command('stall');
  const started=performance.now();
  const timedLook=async (target,color)=>{
    const reply=await look(target);
    return {...imageInfo(reply,target.windowId,color),elapsedMs:Math.round(performance.now()-started)};
  };
  const [stalled, unaffected]=await Promise.all([
    timedLook(root,[65,105,225]),
    timedLook(otherRoot,[255,165,0]),
  ]);
  log('a window stalled for twelve seconds and a second process both return within the capture budget',
    {stalled,unaffected},
    (stalled.good||stalled.code==='capture_failed')&&stalled.elapsedMs<6500&&unaffected.good&&unaffected.elapsedMs<6800);
} catch(error) {
  log('runner error',{error:error.stack,stage},false);
} finally {
  await probe?.command('exit');
  await healthy?.command('exit');
  await delay(350);
  for(const process of procs) if (process.exitCode===null) process.kill();
  fs.writeFileSync(path.join(stage,'results.json'),JSON.stringify(outputs,null,2)+'\n');
  console.log(stage);
}
if(outputs.some(row=>!row.pass)) process.exitCode=1;
