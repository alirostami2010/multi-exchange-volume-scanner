/**
 * ماژول ذخیره‌سازی خنثی‌شده
 * دیگر دیتای سنگین تاریخچه مارکت ذخیره نمی‌شود تا حجم ریپو سبک بماند.
 */
export async function saveMarketSnapshot() {
  return { historyCount: 0, summaryCount: 0 };
}
