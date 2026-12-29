import { mount } from 'svelte'
import App from './App.svelte'
import '../../design-system/src/tokens.css'
import './away.css'
mount(App, {target: document.getElementById('app')!})
