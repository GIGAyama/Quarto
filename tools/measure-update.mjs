/*
 * 更新の挙動の実測（GIGA Standard v5 §7-5）。
 *
 *   npm run build
 *   node tools/serve-dist.mjs &
 *   node tools/measure-update.mjs
 *
 * 確かめること:
 *   1. 版を上げて 3秒放置しても waiting のままか（勝手に切り替わらない）
 *   2. そのあいだ画面が読み込み直されないか（打ちかけの状態が消えない）
 *   3. 「さいしんに する」を押したら切り替わり、古いキャッシュが消えるか
 *   4. そのとき他アプリのキャッシュが残っているか
 *
 * dist/sw.js を書き換えるので、必ずビルドしたあとに走らせること。
 */
import { chromium } from 'playwright';
import { readFile, writeFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SW = join(ROOT, 'dist/sw.js');
const ORIGIN = process.env.MEASURE_ORIGIN || 'http://localhost:4173';
const URL_APP = `${ORIGIN}/`;
// src/sw.js の CACHE_PREFIX + 'static-'。版の部分はビルドのたびに変わる
const STATIC_PREFIX = 'giga-quarto-static-';

const results = [];
const record = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log(`${ok ? '✅' : '❌'} ${name}${detail ? ` — ${detail}` : ''}`);
};

const original = await readFile(SW, 'utf8');

const browser = await chromium.launch(
  process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : {}
);
const ctx = await browser.newContext({ viewport: { width: 1366, height: 768 } });
const page = await ctx.newPage();

try {
  // --- 旧版を入れる ---------------------------------------------------
  await page.goto(URL_APP, { waitUntil: 'networkidle' });
  await page.waitForFunction(async () => {
    const r = await navigator.serviceWorker.getRegistration();
    return !!(r && r.active);
  }, null, { timeout: 15000 });

  // 他アプリの控えを置いて、巻き添えで消されないかを見る
  await page.evaluate(() => caches.open('townmap-mikke-static-v1'));

  const before = await page.evaluate(() => caches.keys());
  const oldStatic = before.find((k) => k.startsWith(STATIC_PREFIX));
  record('旧版のキャッシュができている', Boolean(oldStatic), JSON.stringify(before));
  if (!oldStatic) throw new Error('旧版のキャッシュが無いので、版を上げたときのふるまいを確かめられない');

  // --- 新版を置く（APP_VERSION を上げる） -----------------------------
  // 版は決め打ちにしない。ビルドのたびに dist の中身から刻まれる（tools/build-sw.mjs）。
  // 以前は "v2" を探して "v3" に置きかえていたため、版を中身から刻むようにしてからは
  // 毎回ここで止まり、更新のふるまいを一度も確かめていなかった。
  // いま入っている版を、できたキャッシュの名前から読み、それに印を足して新しい版にする。
  const oldVersion = oldStatic.slice(STATIC_PREFIX.length);
  const newVersion = `${oldVersion}next`;
  const quoted = [`"${oldVersion}"`, `'${oldVersion}'`];
  const hits = quoted.reduce((n, q) => n + original.split(q).length - 1, 0);
  if (hits !== 1) throw new Error(`dist/sw.js の中に版 ${oldVersion} が ${hits} 個ありました（1 個のはず）`);
  const bumped = quoted.reduce((s, q) => s.replace(q, q.replace(oldVersion, newVersion)), original);
  await writeFile(SW, bumped);

  let navigations = 0;
  page.on('framenavigated', (f) => {
    if (f === page.mainFrame()) navigations++;
  });

  await page.evaluate(async () => {
    const r = await navigator.serviceWorker.getRegistration();
    await r.update();
  });

  // 3秒放置。押していないのだから waiting のままでなければならない。
  await page.waitForTimeout(3000);

  const state = await page.evaluate(async () => {
    const r = await navigator.serviceWorker.getRegistration();
    return { waiting: !!r.waiting, active: r.active ? r.active.state : null };
  });
  record('押すまで切り替わらない（3秒放置して waiting のまま）', state.waiting, JSON.stringify(state));
  record('放置中に画面が読み込み直されない', navigations === 0, `画面遷移 ${navigations}回`);

  const toastShown = await page.locator('.update-toast').isVisible().catch(() => false);
  record('更新のお知らせが出ている', toastShown, toastShown ? '「あたらしい ばん が あります」' : '出なかった');

  // --- 押す -----------------------------------------------------------
  const navPromise = page.waitForNavigation({ timeout: 15000 }).catch(() => null);
  await page.click('.update-toast button');
  await navPromise;
  await page.waitForTimeout(1500);

  const after = await page.evaluate(() => caches.keys());
  record('押したら新しい版に切り替わった', after.includes(STATIC_PREFIX + newVersion), JSON.stringify(after));
  record('古い版のキャッシュが消えた', !after.includes(oldStatic), JSON.stringify(after));
  record(
    '他アプリのキャッシュは残っている',
    after.includes('townmap-mikke-static-v1'),
    JSON.stringify(after)
  );
} finally {
  await writeFile(SW, original); // dist を元に戻す
  await browser.close();
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 件が基準を満たした`);
if (failed.length) {
  for (const f of failed) console.log(`  - ${f.name}: ${f.detail}`);
  process.exitCode = 1;
}
