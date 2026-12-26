import {defineConfig, devices} from '@playwright/test';

export default defineConfig({
  testDir: 'tests',
  forbidOnly: !!process.env.CI,
  use: {baseURL: 'http://localhost:4173', reducedMotion: 'reduce'},
  projects: [
    {name: 'chromium', use: {...devices['Desktop Chrome'], channel: process.env.PW_CHANNEL}},
    {name: 'firefox', use: devices['Desktop Firefox']},
    {name: 'webkit', use: devices['Desktop Safari']},
  ],
  webServer: {command: 'npm run build && npm run preview -- --port 4173 --strictPort', url: 'http://localhost:4173', reuseExistingServer: !process.env.CI},
});
