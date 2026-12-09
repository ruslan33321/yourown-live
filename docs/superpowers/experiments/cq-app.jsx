import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';

const RECTS = {
  0: { left: '0%', top: '0%', width: '50%', height: '100%' },
  1: { left: '50%', top: '0%', width: '50%', height: '100%' },
};

// 复刻 pane-wrapper 的关键样式：container + 绝对定位 + overflow hidden
const paneStyle = (rect, visible) => ({
  position: 'absolute',
  left: rect.left, top: rect.top, width: rect.width, height: rect.height,
  containerType: 'size',
  display: visible ? 'flex' : 'none',
  flexDirection: 'column',
  overflow: 'hidden',
  borderRadius: '12px',
  border: '1px solid #333',
});

function Inner({ slot }) {
  const box = React.useRef(null);
  React.useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      window.__cq = window.__cq || {};
      window.__cq[slot] = { w: Math.round(el.getBoundingClientRect().width) };
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [slot]);
  return React.createElement('div', { ref: box, style: { flex: 1, background: '#123' } }, 'slot ' + slot);
}

function App({ orderRef }) {
  const [order, setOrder] = useState(['A', 'B']);
  orderRef.current = setOrder;
  return React.createElement('div', { style: { position: 'relative', width: '800px', height: '300px' } },
    ['A', 'B'].map((uid) => {
      const slot = order.indexOf(uid);
      return React.createElement('div', { key: uid, 'data-uid': uid, style: paneStyle(RECTS[slot], true) },
        React.createElement(Inner, { slot }),
        React.createElement('webview', { 'data-uid': uid, src: 'about:blank#' + uid, style: { flex: 1, width: '100%' } })
      );
    })
  );
}

window.__boot = () => {
  const ref = {};
  createRoot(document.getElementById('root')).render(React.createElement(App, { orderRef: ref }));
  window.__setOrder = (o) => ref.current(o);
};
window.__ids = () => Array.from(document.querySelectorAll('webview')).map((w) => ({
  uid: w.getAttribute('data-uid'),
  wcId: w.getWebContentsId(),
  w: Math.round(w.getBoundingClientRect().width),
}));