import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'

// GitHub Pages can't send a frame-ancestors header, so refuse to run inside
// another site's page; otherwise it could overlay the app to trick clicks.
if (window.top !== window.self) {
  document.body.textContent = 'Nostr Chat cannot run inside another page. Open it directly.'
} else {
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  )
}
