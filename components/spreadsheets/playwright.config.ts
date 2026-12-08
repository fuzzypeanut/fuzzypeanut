import { defineConfig } from '@playwright/test';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';

// Use a locally cached Chromium when the Playwright-pinned build isn't installed.
// Override with PW_CHROMIUM=/path/to/chrome.
const fallback = `${homedir()}/.cache/ms-playwright/chromium-1228/chrome-linux64/chrome`;
const executablePath = process.env.PW_CHROMIUM ?? (existsSync(fallback) ? fallback : undefined);

export default defineConfig({
  testDir: 'e2e',
  timeout: 60_000,
  use: {
    baseURL: 'http://127.0.0.1:4179/',
    launchOptions: executablePath ? { executablePath } : {},
    viewport: { width: 1440, height: 900 },
    permissions: ['clipboard-read', 'clipboard-write'],
  },
  webServer: {
    command: 'npx vite preview --port 4179 --strictPort --host 127.0.0.1',
    url: 'http://127.0.0.1:4179/',
    reuseExistingServer: false,
    timeout: 60_000,
  },
});
