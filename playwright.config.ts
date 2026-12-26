import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: './test/ui',
  workers: 1,
  timeout: 45000,
  expect: { timeout: 10000 },
  reporter: 'list',
  use: { browserName: 'chromium', headless: true, screenshot: 'only-on-failure' },
})
