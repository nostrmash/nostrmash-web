import { defineConfig, devices } from "@playwright/test";

const port = Number(process.env.PLAYWRIGHT_PORT ?? process.env.PORT ?? 3000);
const baseURL = `http://127.0.0.1:${port}`;
const testBackend = process.env.PLAYWRIGHT_API_BASE_URL;
const relayMobile = process.env.PLAYWRIGHT_RELAY_MOBILE === "1";

export default defineConfig({
  testDir: "e2e",
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  workers: process.env.CI || relayMobile ? 1 : undefined,
  reporter: process.env.CI ? "github" : "list",
  use: {
    baseURL,
    trace: "on-first-retry",
  },
  projects: relayMobile
    ? [
        { name: "iphone-webkit", use: { ...devices["iPhone 15"] } },
        { name: "android-chromium", use: { ...devices["Pixel 7"] } },
      ]
    : [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: [
    ...(testBackend
      ? []
      : [
          {
            command: "node e2e/mock-api.mjs",
            url: "http://127.0.0.1:8080/healthz",
            reuseExistingServer: !process.env.CI,
            timeout: 30_000,
          },
        ]),
    {
      command: "pnpm start",
      url: baseURL,
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
      env: {
        ...process.env,
        PORT: String(port),
        NOSTRMASH_API_BASE_URL: testBackend ?? "http://127.0.0.1:8080",
        NEXT_PUBLIC_SITE_URL: baseURL,
      },
    },
  ],
});
