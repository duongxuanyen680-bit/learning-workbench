import { chromium } from "playwright";

const launchOptions = {
  headless: true,
  args: ["--no-sandbox", "--disable-dev-shm-usage"],
};

export async function launchBrowser() {
  try {
    return await chromium.launch({ ...launchOptions, channel: "chrome" });
  } catch (error) {
    try {
      return await chromium.launch(launchOptions);
    } catch {
      throw error;
    }
  }
}
