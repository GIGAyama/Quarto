/*
 * 実ブラウザでの実測（GIGA Standard v5 §7）。読むだけでは分からないものを測る。
 *
 *   npm run build
 *   node tools/serve-dist.mjs &            # dist/ を本番と同じ階層で配る
 *   npm i -D playwright                    # ← このリポジトリの依存には入れていない
 *   node tools/measure.mjs
 *
 * Playwright を devDependencies に入れていないのは、授業で使うアプリの
 * npm ci を重くしたくないため。測るときだけ入れる。
 *
 * 測るもの:
 *   1. コントラスト（全画面・全要素）
 *   2. タップ領域 44px（::after 込み）
 *   3. CSP 違反・JS エラー
 *   4. 320px 幅で横スクロールが出ないか
 *   5. Service Worker（登録・初回リロード・更新の待機・他アプリのキャッシュ・オフライン）
 *
 * 1・2・4 は、艦隊共通の scanPage（.claude/skills/giga-measure/scripts/inpage.mjs）で測る。
 * 以前はここに手書きの測定があったが、キャンバスで読んだ色をアルファで割り直していた。
 * getImageData の値はもう割ってあるので 2 度割りになり、半透明の面の上の文字を
 * 実際より読みやすいと判定してしまう（艦隊の別のアプリでは比 3.19 が 4.45 に化けた）。
 * 祖先の opacity も見ていなかった。直す場所を 1 つにするため、測り方は共通のものに寄せ、
 * この道具には「どの画面を、どの順で測るか」だけを残す。
 * inpage.mjs は正本の写しなので、ここからは直さない（直すなら正本を直して配る）。
 */
import { chromium, devices } from 'playwright';
import { readFileSync } from 'node:fs';
import { scanPage } from '../.claude/skills/giga-measure/scripts/inpage.mjs';

const ORIGIN = process.env.MEASURE_ORIGIN || 'http://localhost:4173';
const URL_APP = `${ORIGIN}/`;

const results = [];
const record = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log(`${ok ? '✅' : '❌'} ${name}${detail ? ` — ${detail}` : ''}`);
};

// タップ領域の下限。この道具はずっと 44px で測ってきた。quality.config.json に
// measure.tapMinPx を書いたときは、共通の測定（giga-measure）と同じくそちらに従う。
// 2 つの道具で下限が食い違うと、片方は合格・片方は不合格という読めない結果になる。
const TAP_MIN_PX = (() => {
  try {
    const conf = JSON.parse(readFileSync(new URL('../quality.config.json', import.meta.url), 'utf8'));
    const px = Number(conf && conf.measure && conf.measure.tapMinPx);
    return px > 0 ? px : 44;
  } catch {
    return 44;
  }
})();

// 文字のコントラスト・タップ領域・横へのはみ出しを、いま開いている画面でまとめて測る。
// 返るのは基準に届かなかったものだけ。checked は「何か所を見たか」で、
// 何も見ていないのに 0 件、という嘘の合格を見分けるために結果へ添える。
const scan = (page) => page.evaluate(scanPage, { tapMinPx: TAP_MIN_PX });
const toScreen = (name, r, { taps = true } = {}) => ({
  name,
  bad: r.contrast,
  texts: r.checked.texts,
  tap: taps ? r.taps : [],
  tapsChecked: taps ? r.checked.taps : null
});
const none = (n) => (n == null ? '0件' : `0件（${n} か所を測った）`);

// ---------------------------------------------------------------------------
async function main() {
  // 環境に置いてある Chromium を使いたい場合は PW_CHROMIUM で指すことができる
  const browser = await chromium.launch(
    process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : {}
  );

  // === 1〜4. 表示の実測 ===============================================
  for (const [label, viewport] of [
    ['320×568（設計の下限）', { width: 320, height: 568 }],
    ['375×667（iPhone SE）', { width: 375, height: 667 }],
    ['1366×768（Chromebook）', { width: 1366, height: 768 }]
  ]) {
    const ctx = await browser.newContext({ viewport, deviceScaleFactor: 2 });
    const page = await ctx.newPage();

    const cspViolations = [];
    const jsErrors = [];
    page.on('console', (m) => {
      const t = m.text();
      if (/Content Security Policy|Refused to/i.test(t)) cspViolations.push(t);
    });
    page.on('pageerror', (e) => jsErrors.push(String(e)));

    await page.goto(URL_APP, { waitUntil: 'networkidle' });
    await page.waitForTimeout(800);

    const home = await scan(page);
    const { scrollWidth, clientWidth, offenders } = home.overflow;
    const scrollX = scrollWidth - clientWidth;
    record(
      `[${label}] 横スクロールが出ない`,
      scrollX <= 0,
      `はみ出し ${scrollX}px${offenders.length ? ` ${JSON.stringify(offenders)}` : ''}`
    );

    // ルール説明を開いた状態も測る（モーダルの中がいちばん見落とされる）
    const screens = [];
    screens.push(toScreen('通常画面', home));

    // ルール説明は4枚続く。1枚ずつ歩いて、全部測る。
    await page.click('button[aria-label="ルールを見る"]');
    for (let i = 1; i <= 4; i++) {
      await page.waitForSelector('.swal2-popup');
      await page.waitForTimeout(400);
      screens.push(toScreen(`ルール説明 ${i}/4`, await scan(page)));
      await page.click('.swal2-confirm');
      await page.waitForTimeout(300);
    }
    await page.waitForSelector('.swal2-popup', { state: 'detached' });

    // 「最初から」の確認ダイアログ
    await page.click('button:has-text("から")');
    await page.waitForSelector('.swal2-popup');
    await page.waitForTimeout(400);
    screens.push(toScreen('やりなおす確認', await scan(page)));

    // 勝ち・引き分けのポップアップは対局を最後まで進めないと出ないので、
    // 開いているポップアップの中に同じしるしを実際に差し込んで測る。
    // 色はライブラリのスタイルシートから計算されるため、本番と同じ値になる。
    await page.evaluate(() => {
      const host = document.querySelector('.swal2-popup');
      const mk = (kind, inner) => {
        const d = document.createElement('div');
        d.className = `swal2-icon swal2-${kind} swal2-icon-show measure-injected`;
        d.style.display = 'flex';
        d.innerHTML = inner;
        host.appendChild(d);
      };
      mk('info', '<div class="swal2-icon-content">i</div>');
      mk('warning', '<div class="swal2-icon-content">!</div>');
      mk(
        'success',
        '<span class="swal2-success-line-tip"></span><span class="swal2-success-line-long"></span><div class="swal2-success-ring"></div>'
      );
      mk('error', '<span class="swal2-x-mark-line-left"></span><span class="swal2-x-mark-line-right"></span>');
    });
    // しるしは出てくるとき、ライブラリの演出で 0.5〜0.8 秒かけて透明から濃くなる。
    // 途中で測ると、まだ薄い途中の色を測ってしまう（i と ! が 1.1〜1.4 と出た）。
    // scanPage は祖先の opacity まで正しく掛けるので、待たずに測ると演出の途中が出る。
    // 動きが終わるまで待ってから測る（終わらない演出に備えて 5 秒で打ち切る）。
    await page.evaluate(() =>
      Promise.race([
        Promise.all(
          [...document.querySelectorAll('.measure-injected')]
            .flatMap((n) => n.getAnimations({ subtree: true }))
            .map((a) => a.finished)
        ),
        new Promise((resolve) => setTimeout(resolve, 5000))
      ])
    );
    // 差し込んだしるしは押すものではない。この画面のボタンは「やりなおす確認」で測ってある
    screens.push(toScreen('ポップアップのしるし（勝ち・引き分け含む）', await scan(page), { taps: false }));

    // しるしの線は文字ではなく図形なので、背景色として別に測る（基準は 3:1）。
    // scanPage は文字しか見ないので、ここだけはこの道具が自分で測る。
    const marks = await page.evaluate(() => {
      const cv = document.createElement('canvas');
      cv.width = cv.height = 1;
      const ctx = cv.getContext('2d', { willReadFrequently: true });
      // 色は 1px 塗って読む（oklch() なども、ブラウザ自身に sRGB へ直させる）。
      // ⚠️ getImageData の値はもうアルファで割ってある。ここで a で割ると 2 度割りになり、
      //    半透明の色が実際より明るく出る。以前の測定はこれで比を甘く出していた。
      const parse = (s) => {
        ctx.clearRect(0, 0, 1, 1);
        ctx.fillStyle = '#000';
        ctx.fillStyle = s;
        ctx.fillRect(0, 0, 1, 1);
        const d = ctx.getImageData(0, 0, 1, 1).data;
        return [d[0], d[1], d[2], d[3] / 255];
      };
      const over = (fg, bg) => {
        const a = fg[3];
        return [0, 1, 2].map((i) => fg[i] * a + bg[i] * (1 - a)).concat(1);
      };
      const lin = (c) => {
        c /= 255;
        return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
      };
      const lum = ([r, g, b]) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
      const ratio = (a, b) => {
        const l1 = lum(a), l2 = lum(b);
        return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      };
      const bg = parse(getComputedStyle(document.querySelector('.swal2-popup')).backgroundColor);
      const out = [];
      for (const sel of ['.swal2-success-line-tip', '.swal2-x-mark-line-left']) {
        const el = document.querySelector('.measure-injected ' + sel);
        if (!el) continue;
        const color = getComputedStyle(el).backgroundColor;
        out.push({ sel, color, ratio: Math.round(ratio(over(parse(color), bg), bg) * 100) / 100 });
      }
      return out;
    });
    record(
      `[${label}] 勝ち・エラーのしるし（図形）3:1 以上`,
      marks.every((m) => m.ratio >= 3),
      JSON.stringify(marks)
    );

    await page.evaluate(() => document.querySelectorAll('.measure-injected').forEach((n) => n.remove()));

    // Esc で閉じられることも、ここで同時に確かめている
    await page.keyboard.press('Escape');
    await page.waitForSelector('.swal2-popup', { state: 'detached' });

    for (const s of screens) {
      record(
        `[${label}] ${s.name}: コントラスト 4.5:1 未満`,
        s.bad.length === 0,
        s.bad.length ? JSON.stringify(s.bad) : none(s.texts)
      );
      record(
        `[${label}] ${s.name}: タップ領域 ${TAP_MIN_PX}px 未満`,
        s.tap.length === 0,
        s.tap.length ? JSON.stringify(s.tap) : none(s.tapsChecked)
      );
    }

    record(`[${label}] CSP 違反`, cspViolations.length === 0, cspViolations.join(' / ') || '0件');
    record(`[${label}] JS エラー`, jsErrors.length === 0, jsErrors.join(' / ') || '0件');

    await ctx.close();
  }

  // === 5. PWA の挙動 ==================================================
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 768 } });
  const page = await ctx.newPage();

  // 他アプリのキャッシュを2つ置いてから開き、巻き添えで消えないかを見る
  await page.goto(`${ORIGIN}/offline.html`);
  await page.evaluate(async () => {
    await caches.open('townmap-mikke-static-v1');
    await caches.open('keisan-card-static-v3');
  });

  let navigations = 0;
  page.on('framenavigated', (f) => {
    if (f === page.mainFrame()) navigations++;
  });

  await page.goto(URL_APP, { waitUntil: 'networkidle' });
  await page.waitForTimeout(2500);

  const reg = await page.evaluate(async () => {
    const r = await navigator.serviceWorker.getRegistration();
    return r ? { scope: r.scope, active: !!r.active, waiting: !!r.waiting } : null;
  });
  record('Service Worker が登録されている', !!reg && reg.active, JSON.stringify(reg));

  // まっさらな状態で1回開いたときの画面遷移。1回なら正常、2回なら勝手にリロードしている。
  record('初回訪問で勝手にリロードしない', navigations === 1, `画面遷移 ${navigations}回`);

  const cacheNames = await page.evaluate(() => caches.keys());
  record(
    '他アプリのキャッシュが残っている',
    cacheNames.includes('townmap-mikke-static-v1') && cacheNames.includes('keisan-card-static-v3'),
    JSON.stringify(cacheNames)
  );
  record(
    '自アプリのキャッシュ接頭辞が付いている',
    cacheNames.some((n) => n.startsWith('giga-quarto-')),
    JSON.stringify(cacheNames.filter((n) => n.startsWith('giga-quarto-')))
  );

  // 圏外にして再読み込み。手元の控えで起動できるか。
  await ctx.setOffline(true);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1200);
  const bootedOffline = await page.evaluate(
    () => !!document.querySelector('#root') && document.querySelectorAll('#root *').length > 0
  );
  record('圏外でも起動する', bootedOffline, bootedOffline ? '盤面まで描画された' : '描画されなかった');

  // 本体の控えだけ消してから圏外で開くと offline.html が出るか
  await ctx.setOffline(false);
  await page.evaluate(async () => {
    for (const name of await caches.keys()) {
      if (!name.startsWith('giga-quarto-')) continue;
      const c = await caches.open(name);
      for (const req of await c.keys()) {
        if (/\/(index\.html)?$/.test(new URL(req.url).pathname)) await c.delete(req);
      }
    }
  });
  await ctx.setOffline(true);
  await page.goto(URL_APP, { waitUntil: 'domcontentloaded' }).catch(() => {});
  await page.waitForTimeout(800);
  const offlineShown = await page.evaluate(() =>
    document.body.textContent.includes('インターネットに つながっていません')
  );
  record('本体の控えが無いときは offline.html が出る', offlineShown, offlineShown ? '表示された' : '出なかった');

  await ctx.setOffline(false);
  await browser.close();

  // ---------------------------------------------------------------------
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 件が基準を満たした`);
  if (failed.length) {
    console.log('\n満たしていないもの:');
    for (const f of failed) console.log(`  - ${f.name}: ${f.detail}`);
    process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
