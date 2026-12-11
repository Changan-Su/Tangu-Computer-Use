const { app, BrowserWindow } = require('electron')

app.setPath('userData', process.argv[3])
app.whenReady().then(() => {
  const window = new BrowserWindow({ title: 'Tangu A0 Electron', x: 40, y: 60, width: 720, height: 520 })
  window.on('page-title-updated', event => event.preventDefault())
  return window.loadFile(process.argv[2])
}).catch(error => {
  console.error(error)
  app.exit(1)
})
app.on('window-all-closed', () => app.quit())
