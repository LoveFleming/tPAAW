/**
 * E2E: 我的一角／My Studio 隔離測試（2026-12-28）
 *
 * 目的：證明 My Studio 這層新功能對 coding app / PAAW 是「加法」而不是「改寫」。
 *  1. 沒開我的一角時：畫面上不得有任何 studio 標記，玻璃樣式不得生效（顏色要跟原主題一致）
 *  2. 開我的一角時：標記出現、tab sheet 全透明（見得到場景）
 *  3. 關掉我的一角時：所有標記消失、每個面板的 computed style 與進場前「逐字相同」
 *
 * 這個測試不會呼叫 LLM、不會寫任何檔案、不會改資料。
 * 跑法：npx playwright test 11-studio-isolation --reporter=line
 */
import { test, expect } from "@playwright/test";

test.setTimeout(120_000);

type Fp = Record<string, string[]>;

/** 抓「會被玻璃樣式影響」的面板實際算出來的顏色（studio 關閉時必須完全不變） */
async function fingerprint(page: import("@playwright/test").Page): Promise<Fp> {
  return page.evaluate((): Fp => {
    const grab = (sel: string) =>
      Array.from(document.querySelectorAll(sel)).map((el) => {
        const s = getComputedStyle(el as Element);
        return [s.backgroundColor, s.backdropFilter, s.color, s.borderTopColor].join("|");
      });
    return {
      bar: grab('[data-glass="bar"]'),
      tabsbar: grab('[data-glass="tabsbar"]'),
      composer: grab('[data-glass="composer"]'),
      field: grab('[data-glass="field"]'),
      reply: grab('[data-glass="reply"]'),
      marker: [String(!!document.querySelector("[data-paaw-studio]"))],
      paneZ: Array.from(document.querySelectorAll(".paaw-tab-pane")).map((e) => getComputedStyle(e).zIndex),
    };
  });
}

test.describe("My Studio 隔離", () => {
  test.beforeEach(async ({ page }) => {
    // 不用 helpers.gotoHome：那支會等 networkidle，PAAW 有常駐 websocket，永遠不會 idle
    await page.goto("/");
    await page.waitForTimeout(3000);
    await page.getByText(/^execution$/i).first().click().catch(() => {});
    await page.waitForTimeout(1200);
    await page.getByText(/^⚡?\s*coding$/i).first().click().catch(() => {});
    await page.waitForTimeout(2500);

    // coding app 的工作區要「開好專案」才會出現（沒專案時是專案清單）
    const project = page.locator('span[title^="/"]').first();
    if (await project.count()) {
      await project.click().catch(() => {});
      await page.waitForTimeout(6000);
    }
    const ready = await page
      .locator('[data-glass="tabsbar"]')
      .first()
      .waitFor({ timeout: 20_000 })
      .then(() => true)
      .catch(() => false);
    test.skip(!ready, "這台機器沒有可開啟的專案");
  });

  test("沒開我的一角時，不得有任何 studio 標記或玻璃樣式", async ({ page }) => {
    const fp = await fingerprint(page);
    expect(fp.marker[0]).toBe("false");
    await expect(page.locator(".studio-v2")).toHaveCount(0);
    await expect(page.locator("[data-paaw-studio]")).toHaveCount(0);
    // 頁籤列仍吃到原本主題底色（不是透明）
    expect(fp.tabsbar.length).toBeGreaterThan(0);
    for (const v of fp.tabsbar) expect(v.split("|")[0]).not.toBe("rgba(0, 0, 0, 0)");
    // App 分頁容器維持原本 z-index
    for (const z of fp.paneZ) expect(z === "0" || z === "1").toBeTruthy();
  });

  test("開→關我的一角後，面板樣式必須完全還原", async ({ page }) => {
    const before = await fingerprint(page);

    await page.getByLabel("我的一角").first().click();
    await page.waitForTimeout(2500);
    await expect(page.locator('[data-paaw-studio="on"]')).toHaveCount(1);
    // tab sheet 必須全透明（見得到場景，不是奶油色面板）
    const sheetBg = await page.evaluate(() => {
      const el = document.querySelector(".studio-v2-tabsheet");
      return el ? getComputedStyle(el).backgroundColor : "missing";
    });
    expect(sheetBg).toBe("rgba(0, 0, 0, 0)");

    await page.locator(".sv2-top button", { hasText: "回到工作" }).first().click();
    await page.waitForTimeout(2000);

    const after = await fingerprint(page);
    expect(after).toEqual(before);
  });
});
