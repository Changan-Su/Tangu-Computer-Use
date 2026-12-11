const { app, BrowserWindow } = require('electron')
const { writeFileSync } = require('node:fs')

const [, , page, profile, ready, option] = process.argv
app.setPath('userData', profile)
if (option !== 'default') app.commandLine.appendSwitch(option.slice(2))

app.whenReady().then(async () => {
  const window = new BrowserWindow({ title: 'Tangu P1 Electron counter', frame: false, x: 40, y: 60, width: 720, height: 520 })
  window.on('page-title-updated', event => event.preventDefault())
  await window.loadFile(page)
  writeFileSync(ready, JSON.stringify({ timestamp: Date.now() }))
}).catch(error => {
  console.error(error)
  app.exit(1)
})
app.on('window-all-closed', () => app.quit())
