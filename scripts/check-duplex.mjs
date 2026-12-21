// Run the native WebSocket transport against a loopback provider. No real
// credentials, mic, playback, windows, screen capture or macOS input.
import { WebSocketServer } from 'ws'
import { once } from 'node:events'
import { spawn } from 'node:child_process'
import assert from 'node:assert/strict'
const server = new WebSocketServer({host: '127.0.0.1', port: 0, path: '/fixture'})
await once(server, 'listening')
let audio = 0, video = 0, previousFrame = 0, ended = false
const results = []
const fixture = spawn(process.argv[2], [String(server.address().port)], {stdio:'inherit', timeout: 15000})
server.on('connection', (ws, req) => {
  assert.equal(req.headers['x-goog-api-key'],'synthetic-test')
  assert.equal(req.url,'/fixture')
  const send = (event_type, body={}) => ws.send(JSON.stringify({event_type, ...body}))
  const call = (id,frame,action) => send('function_call', {call_id:id, name:'window_step',
    arguments:JSON.stringify({frame,action,x:522,y:720,label:'Save'})})
  ws.on('message', data => {
    const msg = JSON.parse(data.toString())
    switch (msg.event_type) {
      case 'interaction.create':
        assert.equal(msg.store,false)
        assert.equal(msg.model,'gemini-live-duplex-1')
        assert.equal(msg.tools[0].name,'window_step')
        assert.equal(msg.generation_config.audio_config.input_stream,'audio/pcm;rate=16000')
        send('interaction.created')
        break
      case 'input.audio.append':
        assert(Buffer.from(msg.data,'base64').length > 0)
        audio++
        if(audio===4) send('output.audio.append',{data:'AAAAAA=='})
        break
      case 'input.video.append': {
        assert.equal(msg.mime_type,'image/jpeg')
        assert.equal(Buffer.from(msg.data,'base64').readUInt16BE(0),0xffd8)
        assert(Date.now()-previousFrame >= 940)
        previousFrame = Date.now()
        video++
        if(video===1) {
          call('unrequested',1000,'click')
          setTimeout(()=>send('output.transcript.start',{source:'user',transcript_id:'a'}),300)
        } else if(video===2) {
          call('old',1000,'click')
          call('one',1001,'click')
          call('one',1001,'click')
          send('output.transcript.start',{source:'user',transcript_id:'b'})
          call('late',1001,'click')
        } else if(video===3) {
          call('mark',1002,'point')
          call('confirm',1002,'down')
        }
        break
      }
      case 'function_result':
        results.push([msg.call_id,msg.result.status])
        if(msg.call_id==='confirm'){
          send('output.transcript.start',{source:'user',transcript_id:'c'})
          ws.send(JSON.stringify({events:[
            {event_type:'output.transcript.delta',transcript_id:'c',text:'停止。'},
            {event_type:'output.transcript.stop',transcript_id:'c'},
            {event_type:'output.audio.append',data:'AQABAA=='}
          ]}))
        }
        break
      case 'interaction.cancel': ended=true; break
      default: assert.fail(msg.event_type)
    }
  })
})
try{
  const [code] = await once(fixture,'exit')
  assert.equal(code,0)
  assert.equal(ended,true)
  assert.deepEqual(results,[
    ['unrequested','stale or unrequested'],['old','stale or unrequested'],['one','interrupted'],
    ['late','stale or unrequested'],['mark','marked'],['confirm','sent']
  ])
  assert.equal(video,3)
  assert(audio>=25)
  console.log('PASS duplex socket, continuous audio, 1 fps, tool confirmation, stale frame rejection, barge-in and stop', {audio,video})
} finally {
  for (const ws of server.clients) ws.terminate()
  server.close()
}
