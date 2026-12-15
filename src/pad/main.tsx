import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '../renderer/styles/tokens.css';
import '../renderer/styles/typography.css';
import '../renderer/styles/player.css';
import '../renderer/styles/overlays.css';
import './pad.css';
import { PadApp } from './PadApp';

createRoot(document.getElementById('pad-root')!).render(
  <StrictMode><PadApp /></StrictMode>,
);
