const {contextBridge,ipcRenderer}=require('electron');
contextBridge.exposeInMainWorld('fixture',{
  command:(value)=>ipcRenderer.invoke('comms-fixture-command',value),
  signal:(payload)=>ipcRenderer.invoke('comms-fixture-signal',payload),
  onSignal:(callback)=>ipcRenderer.on('comms-fixture-signal',(_event,payload)=>callback(payload)),
});
