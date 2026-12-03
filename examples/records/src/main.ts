import { createFellowApp } from '@fellowframework/vue'
import { pages } from './fellow.gen'
import './app.css'

createFellowApp({
  pages,
  title: (title) => (title ? `${title} · records` : 'records'),
})
