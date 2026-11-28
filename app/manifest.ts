import type { MetadataRoute } from 'next'

export default function manifest(): MetadataRoute.Manifest {
  return {
    name: 'UserTasks',
    short_name: 'UserTasks',
    description: 'The open source process platform.',
    id: '/home',
    start_url: '/home',
    scope: '/',
    display: 'standalone',
    background_color: '#FAF8F3',
    theme_color: '#17150F',
    // Long-press the home-screen icon (Android) / app shortcuts: the core phone jobs.
    shortcuts: [
      { name: 'My tasks', short_name: 'Tasks', url: '/tasks', icons: [{ src: '/brand/mark-192.png', sizes: '192x192' }] },
      { name: 'Fill in a form', short_name: 'Forms', url: '/fill', icons: [{ src: '/brand/mark-192.png', sizes: '192x192' }] },
    ],
    icons: [
      { src: '/brand/mark-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/brand/mark-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: '/brand/mark-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
      { src: '/icon.svg', sizes: 'any', type: 'image/svg+xml' },
    ],
  }
}
