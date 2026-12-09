import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';

// 验证：visibility:hidden + 零尺寸 的 pane，webview 是否仍存活、是否仍占资源
function App({ ref2 }) {
  const [visible, setVisible] = useState(true);
  ref2.current = setVisible;
  return React.createElement('div', { style: { position: 'relative', width: '800px', height: '300px' } },
    React.createElement('div', {
      style: {
        position: 'absolute', left: 0, top: 0,
        width: visible ? '100%' : '0px',
        height: visible ? '100%' : '0px',
        visibility: visible ? 'visible' : 'hidden',
        overflow: 'hidden',
      },
    }, React.createElement('webview', { src: 'about:blank#hidden-test', style: { width: '100%', height: '100%' } }))
  );
}
window.__boot = () => {
  const r = {};
  createRoot(document.getElementById('root')).render(React.createElement(App, { ref2: r }));
  window.__setVisible = (v) => r.current(v);
};
window.__state = () => {
  const w = document.querySelector('webview');
  return { wcId: w.getWebContentsId(), w: Math.round(w.getBoundingClientRect().width) };
};