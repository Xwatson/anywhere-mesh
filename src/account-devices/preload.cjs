'use strict';
const {contextBridge,ipcRenderer,webUtils}=require('electron');
contextBridge.exposeInMainWorld('desktopDevice',Object.freeze({
  platform:process.platform,
  frameless:true,
  request:(method,params={})=>ipcRenderer.invoke('desktop:request',method,params),
  getPathForFile:(file)=>{
    try { return (file && webUtils && typeof webUtils.getPathForFile==='function') ? String(webUtils.getPathForFile(file)||'') : ''; }
    catch { return ''; }
  },
  onEvent:(listener)=>{
    if(typeof listener!=='function') return ()=>{};
    const handler=(_event,data)=>listener(data);
    ipcRenderer.on('desktop:event',handler);
    return ()=>ipcRenderer.removeListener('desktop:event',handler);
  }
}));
