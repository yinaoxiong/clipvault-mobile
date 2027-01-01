import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/interop/**/*.test.ts'],
    exclude: ['node_modules/**'],
  },
})
