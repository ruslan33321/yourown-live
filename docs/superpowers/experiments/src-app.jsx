import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';

// 固定 key、固定位置，只改 src —— 验证 src 变化是否必然重建 guest
function App({ ref2 }) {
  const [url, setUrl] = useState('about:blank#one');
  ref2.current = setUrl;
  return React.createElement('div', { style: { position: 'relative', width: '600px', height: '300px' } },
    React.createElement('webview', { key: 'fixed', src: url, style: { position: 'absolute', left: 0, top: 0, width: '600px', height: '300px' } })
  );
}
window.__boot = () => {
  const r = {};
  createRoot(document.getElementById('root')).render(React.createElement(App, { ref2: r }));
  window.__setUrl = (u) => r.current(u);
};
window.__id = () => { const w = document.querySelector('webview'); try { return w.getWebContentsId(); } catch (e) { return 'err'; } };