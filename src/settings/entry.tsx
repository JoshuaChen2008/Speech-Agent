import { createRoot } from 'react-dom/client'
import { SettingsView } from './settings-view'

const root = document.getElementById('root')
if (!root) throw new Error('settings root is missing')

createRoot(root).render(<SettingsView />)
