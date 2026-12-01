import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { mapUploadsPlugin } from './scripts/mapUploadsPlugin.js'

const root = fileURLToPath(new URL('.', import.meta.url))

// https://vite.dev/config/
export default defineConfig({
  plugins: [vue(), mapUploadsPlugin(resolve(root, 'uploads'))],
  server: {
    host: true,
    port: 5174,
  },
  preview: {
    host: true,
    port: 4173,
  },
  build: {
    rollupOptions: {
      input: {
        main: resolve(root, 'index.html'),
        upload: resolve(root, 'upload.html'),
      },
    },
  },
})
