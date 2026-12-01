import { buildDemoPool } from './demoPyPool.js'

self.onmessage = (event) => {
  const { id, data, options } = event.data
  try {
    const pool = buildDemoPool(data, options)
    const { positions, normals, colors, indices } = pool.base
    self.postMessage({ id, pool }, [positions.buffer, normals.buffer, colors.buffer, indices.buffer])
  } catch (error) {
    self.postMessage({ id, error: error?.message ?? String(error) })
  }
}
